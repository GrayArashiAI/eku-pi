import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEditToolDefinition } from '@earendil-works/pi-coding-agent';
import type { TriggerReason } from '@eku-pi/shared';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { openDatabase } from './db/database.js';
import type { EntityRow } from './db/entities.js';
import {
  buildTurnNote,
  LOOKUP_NOTES,
  MEDIA_PENDING_NOTE,
  omittedNote,
  STICKER_NOTE,
  TURN_NOTES,
  WAKEUP_COMBINED_NOTE,
  WAKEUP_ONLY_NOTE,
  withMediaPendingNote,
} from './gateway/turn-input.js';
import type { TriggerRef } from './gateway/types.js';
import { unsentNote } from './gateway/unsent-note.js';
import { MediaFiles } from './media/media-files.js';
import { FileMediaStore } from './media/store.js';
import type { VisibleMediaRef } from './media/turn-media.js';
import { visualMatchConfig } from './media/visual-match.js';
import { renderKnownMemoryLine, renderRecalledMemories, type TurnMemory } from './memory/note.js';
import { createSandboxBashTool } from './pi/bash-tool.js';
import { ChatCompactionHandler } from './pi/compaction.js';
import { createEntityReadTool, createEntityWriteTool } from './pi/file-tools.js';
import {
  buildChatSystemPrompt,
  PROTOCOL_FIXED_PROMPT,
  REPLY_PROMPT,
  SPEAK_PROMPT,
} from './pi/prompt-builder.js';
import { MODEL_SECTION_TEXT } from './pi/session-prompt.js';
import { NO_VISION_TOOL_NOTE } from './pi/turn-images.js';
import { pictureLabel } from './pi/turn-pictures.js';
import { AppSettingsService } from './settings/app-settings.js';
import { MockPlatformAdapter } from './test-harness/mock-adapter.js';
import { createBilibiliTools } from './tools/bilibili.js';
import { createDouyinPostTool } from './tools/douyin-post.js';
import { createFetchUrlTool } from './tools/fetch-url.js';
import { createGroupInfoTool } from './tools/group-info.js';
import { createInspectMediaTool } from './tools/inspect-media.js';
import { createOpenForwardTool } from './tools/open-forward.js';
import { createReadChatTool } from './tools/read-chat.js';
import { createRecallMemoryTool } from './tools/recall-memory.js';
import { createRememberTool } from './tools/remember.js';
import { createScheduleWakeupTool } from './tools/schedule-wakeup.js';
import { createSendMessageTool } from './tools/send-message.js';
import { createUnsendMessageTool } from './tools/unsend-message.js';
import { createWebSearchTool } from './tools/web-search.js';
import { createXPostTool } from './tools/x-post.js';
import { VirtualClock } from './util/virtual-clock.js';

// 「接」 reads as stock AI phrasing (接住, 接梗), and the chat model copies what its prompts say.
// Prompts that only the describer, decision or memory models read are not collected here.
const FORBIDDEN = '接';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

/** A text the chat model can be shown, and where it comes from. */
interface Visible {
  source: string;
  text: string;
}

const REASONS: readonly TriggerReason[] = ['dm', 'at', 'reply', 'wake', 'alias', 'follow', 'chime'];

function trigger(reason: TriggerReason): TriggerRef {
  return {
    messageId: 'msg_1',
    seq: 1,
    userId: 'usr_1',
    reason,
    createdAt: 0,
    byOperator: false,
    pointId: null,
  };
}

const RECALLED: TurnMemory['recalled'] = [
  { content: 'x', date: '2026-12-19', renamed: [] },
  { content: 'y', date: '2026-11-20', renamed: [{ old: 'a', current: 'b', uid: 'u7' }] },
];
const KNOWN = { people: [{ uid: 'u3', name: 'c' }], group: true };

/** Turn notes, as their lines and as the builders put them together. */
function noteTexts(): Visible[] {
  const out: Visible[] = Object.entries(TURN_NOTES).map(([reason, text]) => ({
    source: `TURN_NOTES.${reason}`,
    text,
  }));
  out.push(
    ...Object.entries(LOOKUP_NOTES).map(([way, text]) => ({ source: `LOOKUP_NOTES.${way}`, text })),
    { source: 'MEDIA_PENDING_NOTE', text: MEDIA_PENDING_NOTE },
    { source: 'STICKER_NOTE', text: STICKER_NOTE },
    { source: 'omittedNote', text: omittedNote(3) },
    { source: 'unsentNote', text: unsentNote('x') },
    { source: 'NO_VISION_TOOL_NOTE', text: NO_VISION_TOOL_NOTE },
    { source: 'WAKEUP_ONLY_NOTE', text: WAKEUP_ONLY_NOTE },
    { source: 'WAKEUP_COMBINED_NOTE', text: WAKEUP_COMBINED_NOTE },
  );
  for (const chatType of ['group', 'dm'] as const) {
    out.push({
      source: `renderKnownMemoryLine(${chatType})`,
      text: renderKnownMemoryLine(chatType, KNOWN),
    });
  }
  for (const reason of REASONS) {
    for (const hasWakeups of [false, true]) {
      const note = (mediaPending: boolean) =>
        buildTurnNote({
          triggers: [trigger(reason)],
          omitted: 3,
          isFirstDelivery: false,
          lookup: 'tool',
          habits: { openings: ['诶'], endings: ['ww', '～'], long: true },
          memory: { chatType: reason === 'dm' ? 'dm' : 'group', recalled: RECALLED, known: KNOWN },
          stickerTarget: false,
          mediaPending,
          hasWakeups,
        });
      const source = `${reason}, hasWakeups=${hasWakeups}`;
      out.push(
        { source: `buildTurnNote(${source})`, text: note(true) },
        { source: `withMediaPendingNote(${source})`, text: withMediaPendingNote(note(false)) },
      );
    }
  }
  for (const chatType of ['group', 'dm'] as const) {
    out.push({
      source: `buildTurnNote(wakeups only, ${chatType})`,
      text: buildTurnNote({
        triggers: [],
        omitted: 3,
        isFirstDelivery: false,
        lookup: null,
        habits: { openings: ['诶'], endings: [], long: true },
        memory: { chatType, recalled: RECALLED, known: KNOWN },
        stickerTarget: false,
        mediaPending: true,
        hasWakeups: true,
      }),
    });
  }
  const ref: VisibleMediaRef = {
    messageId: 'msg_1',
    seq: 12,
    index: 2,
    contentId: 'abcdef0123456789abcdef0123456789',
    kind: 'gif',
    undescribed: false,
  };
  for (const frames of [null, 6]) {
    out.push({
      source: `pictureLabel(frames=${frames})`,
      text: pictureLabel(ref, { mimeType: 'image/jpeg', data: Buffer.alloc(0), frames }),
    });
  }
  return out;
}

/** The parts of the system prompt this server writes; the persona's own text is the owner's. */
function systemPromptTexts(): Visible[] {
  const out: Visible[] = [
    { source: 'SPEAK_PROMPT', text: SPEAK_PROMPT },
    { source: 'PROTOCOL_FIXED_PROMPT', text: PROTOCOL_FIXED_PROMPT },
    { source: 'REPLY_PROMPT', text: REPLY_PROMPT },
    { source: 'MODEL_SECTION_TEXT', text: MODEL_SECTION_TEXT },
  ];
  for (const chatType of ['group', 'dm'] as const) {
    out.push({
      source: `buildChatSystemPrompt(${chatType})`,
      text: buildChatSystemPrompt({
        personaName: '小助手',
        aliases: ['小助'],
        ownerNames: ['阿澄'],
        systemPrompt: '',
        background: 'x',
        chatType,
        stickers: [{ shortCode: 's1', description: 'x' }],
        timeZone: 'Asia/Tokyo',
        memory: { recallTool: true },
        styleHabits: { repeats: true, long: true },
      }),
    });
  }
  return out;
}

/** Every description in a JSON schema, nested ones included. */
function schemaDescriptions(schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(schemaDescriptions);
  if (schema === null || typeof schema !== 'object') return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    key === 'description' && typeof value === 'string' ? [value] : schemaDescriptions(value),
  );
}

interface ToolText {
  name: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: unknown;
}

function toolDefinitionTexts(tool: ToolText): Visible[] {
  const source = `tool ${tool.name}`;
  return [
    { source: `${source} description`, text: tool.description },
    ...(tool.promptSnippet
      ? [{ source: `${source} promptSnippet`, text: tool.promptSnippet }]
      : []),
    ...(tool.promptGuidelines ?? []).map((text) => ({
      source: `${source} promptGuidelines`,
      text,
    })),
    ...schemaDescriptions(tool.parameters).map((text) => ({
      source: `${source} parameters`,
      text,
    })),
  ];
}

/** The definitions of every tool a runtime can register; none of them runs here. */
function toolTexts(): Visible[] {
  const handle = openDatabase(':memory:');
  try {
    const clock = new VirtualClock();
    const settings = new AppSettingsService(handle, clock);
    const logger = pino({ level: 'silent' });
    const noTurn = (): never => {
      throw new Error('No turn runs here');
    };
    const view = { groupId: 'grp_1', accountId: 'acc_1' };
    const cwd = '/workspaces/ent_1';
    const noMemory = async (): Promise<never> => {
      throw new Error('Nothing is recalled here');
    };
    // The memory tools read the entity only when they run.
    const entity = {} as EntityRow;
    const tools: ToolText[] = [
      // Both descriptions, and every parameter.
      ...[false, true].map((offered) =>
        createSendMessageTool({
          handle,
          adapter: new MockPlatformAdapter('acc_1', () => {}, clock),
          sendPrep: {
            prepare: async () => {
              throw new Error('Nothing is sent here');
            },
          },
          cards: {
            prepare: async () => {
              throw new Error('Nothing is shared here');
            },
          },
          mediaIds: { resolve: noTurn },
          files: { load: noTurn, noteSent: noTurn, sentAs: noTurn },
          clock,
          logger,
          offer: {
            stickers: offered,
            openedMedia: offered,
            files: offered,
            cards: offered ? { videos: true, pages: true } : null,
            replyQuote: offered,
            mentions: offered,
          },
          getTurnContext: noTurn,
        }),
      ),
      createReadChatTool({
        handle,
        clock,
        view,
        selfDisplayName: '小助手',
        getTimeZone: () => 'Asia/Tokyo',
        maxOcrChars: settings.get().media.maxOcrChars,
        visualMatch: () => visualMatchConfig(settings.get().media),
        getSeenToSeq: () => 0,
        raiseSeenToSeq: () => {},
      }),
      ...[false, true].map((opensMedia) =>
        createInspectMediaTool({
          handle,
          files: new MediaFiles({
            handle,
            // The store only keeps the path; nothing is read or written.
            store: new FileMediaStore(path.join(os.tmpdir(), 'eku-chat-visible-unused')),
            settings,
            clock,
            logger,
          }),
          describer: {
            ask: async () => {
              throw new Error('Nothing is asked here');
            },
          },
          mediaIds: { resolve: noTurn },
          opensMedia,
          getTurn: noTurn,
        }),
      ),
      createOpenForwardTool({
        handle,
        readRecord: noTurn,
        opener: { open: noTurn },
        entityId: 'ent_1',
        view,
        selfDisplayName: '小助手',
        settings,
        time: { begin: noTurn },
      }),
      createUnsendMessageTool({
        handle,
        adapter: { recallMessage: noTurn },
        clock,
        logger,
        view,
        chatType: 'group',
        platformTargetId: 'grp_1',
      }),
      // Every topic, and one alone.
      ...[true, false].map((group) =>
        createGroupInfoTool({
          handle,
          fetchInfo: noTurn,
          fetchAnnouncements: noTurn,
          avatarUrl: noTurn,
          opener: { open: noTurn },
          entityId: 'ent_1',
          view,
          offer: { info: group, announcements: group, avatars: true },
          opensPictures: true,
          settings,
          time: { begin: noTurn },
          logger,
        }),
      ),
      createRecallMemoryTool({
        entity,
        memory: { recall: noMemory },
        maxChars: settings.get().memory.entryMaxChars,
        getTurn: noTurn,
      }),
      createRememberTool({
        entity,
        memory: {
          remember: () => {
            throw new Error('Nothing is remembered here');
          },
        },
        maxChars: settings.get().memory.entryMaxChars,
        getTurn: noTurn,
      }),
      createWebSearchTool({
        client: {
          isAvailable: () => true,
          findsPictures: () => true,
          search: async () => {
            throw new Error('Nothing is searched here');
          },
        },
        scope: { entityId: 'ent_1', groupId: 'grp_1', modelGroupId: 'mg_1' },
        settings,
        pictures: true,
        time: { begin: noTurn },
      }),
      // Both descriptions: with the tools for them registered, it points to them.
      ...[false, true].map((offered) =>
        createFetchUrlTool({
          reader: {
            read: async () => {
              throw new Error('Nothing is read here');
            },
          },
          settings,
          bilibiliTools: offered,
          xPostTool: offered,
          douyinTool: offered,
          media: offered ? { opener: { open: noTurn }, entityId: 'ent_1' } : null,
          time: { begin: noTurn },
        }),
      ),
      createXPostTool({
        reader: { read: noTurn },
        settings,
        opensMedia: true,
        time: { begin: noTurn },
      }),
      createDouyinPostTool({
        posts: { read: noTurn },
        chapters: { read: noTurn },
        settings,
        opensMedia: true,
        time: { begin: noTurn },
      }),
      // Both bilibili_subtitles descriptions: with and without the transcription fallback.
      ...[false, true].flatMap((transcription) =>
        createBilibiliTools({
          service: {
            videoInfo: noTurn,
            search: noTurn,
            speech: noTurn,
          },
          scope: { entityId: 'ent_1', groupId: 'grp_1', modelGroupId: 'mg_1' },
          settings,
          subtitles: true,
          transcription,
          webSearch: true,
          time: { begin: noTurn },
          clock,
        }),
      ),
      createScheduleWakeupTool({
        service: { create: noTurn, update: noTurn, cancel: noTurn, list: noTurn },
        repo: { getByNo: noTurn },
        entityId: 'ent_1',
        settings,
        currentTurn: noTurn,
      }),
      createEntityReadTool(cwd, {
        operations: { readFile: async () => Buffer.from(''), access: async () => {} },
        workspace: true,
        hasBash: () => false,
      }),
      createEntityWriteTool(cwd, { writeFile: async () => {}, mkdir: async () => {} }),
      createEditToolDefinition(cwd),
      createSandboxBashTool(cwd, { exec: async () => ({ exitCode: 0 }) }, { browser: true }),
    ];
    return tools.flatMap(toolDefinitionTexts);
  } finally {
    handle.close();
  }
}

// Tool results and errors, the request rewrite of earlier images, the chat XML, memory text
// and the memory category words are built inline, so the modules that build them stand in for
// their texts: every line with Chinese outside a comment there is collected. Apart from the
// tools' UI labels, each is a literal the model can be shown.
const MODEL_TEXT_MODULES = [
  'apps/server/src/tools/send-message.ts',
  'apps/server/src/tools/read-chat.ts',
  'apps/server/src/tools/inspect-media.ts',
  'apps/server/src/tools/recall-memory.ts',
  'apps/server/src/tools/remember.ts',
  'apps/server/src/tools/web-search.ts',
  'apps/server/src/tools/fetch-url.ts',
  'apps/server/src/tools/x-post.ts',
  'apps/server/src/tools/group-info.ts',
  'apps/server/src/tools/unsend-message.ts',
  'apps/server/src/tools/workspace-files.ts',
  'apps/server/src/tools/link-card.ts',
  'apps/server/src/tools/bilibili.ts',
  'apps/server/src/tools/schedule-wakeup.ts',
  'apps/server/src/wakeup/service.ts',
  'apps/server/src/gateway/turn-input.ts',
  'apps/server/src/util/text.ts',
  'apps/server/src/bilibili/yt-dlp.ts',
  'apps/server/src/bilibili/audio.ts',
  'apps/server/src/util/tool-budget.ts',
  'apps/server/src/pi/sandbox-ops.ts',
  'apps/server/src/pi/provider-closure.ts',
  'apps/server/src/messages/message-view.ts',
  'apps/server/src/memory/render.ts',
  'apps/server/src/memory/note.ts',
  'packages/shared/src/serializer/chat-xml.ts',
  'packages/shared/src/types/memory.ts',
];

const HAN = /\p{Script=Han}/u;

function moduleLiterals(file: string): Visible[] {
  const lines = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').split('\n');
  return lines.flatMap((line, i) => {
    const code = line.trim();
    const comment = code.startsWith('//') || code.startsWith('/*') || code.startsWith('*');
    return HAN.test(code) && !comment ? [{ source: `${file}:${i + 1}`, text: code }] : [];
  });
}

/** The summary's system prompt; the summary then goes into the chat model's context. */
async function summaryPromptText(): Promise<Visible> {
  let systemPrompt: string | null = null;
  await new ChatCompactionHandler().compact(
    {
      messagesToSummarize: [],
      turnPrefixMessages: [],
      previousSummary: 'x',
      signal: new AbortController().signal,
    },
    async (input) => {
      systemPrompt = input.systemPrompt;
      return 'x';
    },
  );
  if (systemPrompt === null) throw new Error('The summary model was not called');
  return { source: 'chat summary prompt', text: systemPrompt };
}

async function visibleGroups() {
  return {
    notes: noteTexts(),
    memories: [{ source: 'renderRecalledMemories', text: renderRecalledMemories(RECALLED) }],
    systemPrompt: systemPromptTexts(),
    tools: toolTexts(),
    modules: MODEL_TEXT_MODULES.flatMap(moduleLiterals),
    summary: [await summaryPromptText()],
  };
}

// The chat line a shared Bilibili card renders as. A format shown in a rule gets copied into
// her replies, so it lives only in the serializer's output.
const CARD_FORMAT = ['[B站', 'B站视频卡片：'];

describe('text the chat model sees', () => {
  it(`never uses 「${FORBIDDEN}」`, async () => {
    const groups = await visibleGroups();
    // A collector that found nothing would let the check pass on nothing.
    expect([...REASONS].sort()).toEqual(Object.keys(TURN_NOTES).sort());
    for (const [name, texts] of Object.entries(groups)) {
      expect(texts.length, name).toBeGreaterThan(0);
    }
    for (const file of MODEL_TEXT_MODULES) {
      expect(
        groups.modules.some((t) => t.source.startsWith(`${file}:`)),
        file,
      ).toBe(true);
    }
    expect(groups.tools.map((t) => t.source)).toEqual(
      expect.arrayContaining([
        'tool send_message description',
        'tool read_chat parameters',
        'tool inspect_media parameters',
        'tool recall_memory parameters',
        'tool remember parameters',
        'tool web_search description',
        'tool web_search parameters',
        'tool fetch_url description',
        'tool fetch_url parameters',
        'tool bilibili_video description',
        'tool bilibili_video parameters',
        'tool bilibili_search description',
        'tool bilibili_search parameters',
        'tool bilibili_subtitles description',
        'tool bilibili_subtitles parameters',
        'tool schedule_wakeup description',
        'tool schedule_wakeup parameters',
        'tool bash description',
      ]),
    );
    expect(
      new Set(
        groups.tools.filter((t) => t.source === 'tool fetch_url description').map((t) => t.text),
      ).size,
    ).toBe(2);
    expect(
      new Set(
        groups.tools
          .filter((t) => t.source === 'tool bilibili_subtitles description')
          .map((t) => t.text),
      ).size,
    ).toBe(2);

    const hits = Object.values(groups)
      .flat()
      .filter((t) => t.text.includes(FORBIDDEN))
      .map((t) => `${t.source}: ${t.text}`);
    expect(hits).toEqual([]);
  });

  it('shows the Bilibili card line format nowhere but in chat lines', async () => {
    // The serializer's literals hold the format itself, so the modules group is not checked.
    const { modules, ...prompts } = await visibleGroups();
    expect(
      modules.some(
        (t) =>
          t.source.startsWith('packages/shared/src/serializer/chat-xml.ts:') &&
          t.text.includes('[B站视频卡片'),
      ),
    ).toBe(true);
    for (const [name, texts] of Object.entries(prompts)) {
      expect(texts.length, name).toBeGreaterThan(0);
    }
    const hits = Object.values(prompts)
      .flat()
      .filter((t) => CARD_FORMAT.some((f) => t.text.includes(f)))
      .map((t) => `${t.source}: ${t.text}`);
    expect(hits).toEqual([]);
  });
});

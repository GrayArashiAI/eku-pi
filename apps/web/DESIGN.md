---

name: Eku π Console
description: A compact, daytime-bright, Chinese-first operations console. White work surface on a pale grey page, half-pixel edges, one emphasis weight, blue only for focus and "on".
colors: { canvas: "#fafafa", paper: "#ffffff", layer: "#fafafa", inset: "#f2f2f2", track: "#dbdbdb", avatar: "#e4e4e4", chart-rest: "#b8b8b8", ink: "#161616", contrast: "#242424", graphite: "#5c5c5c", faint: "#6e6e6e", veil: "rgb(0 0 0 / 4%)", veil-hover: "rgb(0 0 0 / 6%)", hairline: "rgb(0 0 0 / 8%)", divider: "rgb(0 0 0 / 10%)", input-edge: "rgb(0 0 0 / 14%)", accent: "#3b5cf6", ring: "#3b5cf6", success: "#198b43", success-foreground: "#14713a", success-soft: "#e7f9ea", success-edge: "#b8e9c1", warning: "#d9a02a", warning-foreground: "#80590c", warning-soft: "#fefaec", warning-edge: "#f7e5b5", destructive: "#d92e3c", destructive-foreground: "#b82d35", destructive-soft: "#fceceb", destructive-edge: "#f2bbb7", info: "#3b5cf6", info-foreground: "#3250df", info-soft: "#ecf1fe", info-edge: "#c3d4fd" }
typography: { headline: { fontFamily: '"Inter Variable", "PingFang SC", "Noto Sans SC", "Hiragino Sans GB", "Microsoft YaHei UI", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', fontSize: "15px", fontWeight: 530, lineHeight: "20px" }, title: { fontSize: "13px", fontWeight: 530, lineHeight: "20px" }, body: { fontSize: "13px", fontWeight: 440, lineHeight: "20px" }, caption: { fontSize: "12px", fontWeight: 440, lineHeight: "18px" }, badge: { fontSize: "11px", fontWeight: 530 }, figure: { fontSize: "20px", fontWeight: 530, lineHeight: "28px", letterSpacing: "-0.02em" }, code: { fontFamily: '"Geist Mono Variable", ui-monospace, "Cascadia Mono", "SFMono-Regular", Menlo, Monaco, Consolas, "PingFang SC", "Noto Sans SC", "Hiragino Sans GB", "Microsoft YaHei UI", monospace', fontSize: "12px" } }
rounded: { chip: "4px", control: "6px", panel: "6px", overlay: "10px", frame: "10px" }
spacing: { card-pad: "16px", row-pad: "12px 16px", section-gap: "24px", page-pad: "32px" }
components: { button-primary: { backgroundColor: "{colors.contrast}", textColor: "{colors.paper}", rounded: "{rounded.control}", height: "28px", padding: "0 10px" }, button-outline: { backgroundColor: "{colors.paper}", textColor: "{colors.ink}", rounded: "{rounded.control}", height: "28px", padding: "0 10px" }, input: { backgroundColor: "{colors.paper}", textColor: "{colors.ink}", rounded: "{rounded.control}", height: "28px", padding: "0 8px" }, card: { backgroundColor: "{colors.layer}", rounded: "{rounded.panel}", padding: "{spacing.card-pad}" }, list: { backgroundColor: "{colors.paper}", rounded: "{rounded.panel}" } }
---

<!-- Each group of tokens above is one line because the formatter removes indentation from front matter. The values come from `src/styles/theme.css`. -->

# Design System: Eku π Console

## Overview

A dense operations console. Colours, elevation and font weights are based on OpenCode's published design tokens (MIT, see `THIRD_PARTY_NOTICES.md` in the repository root). The page is pale grey, the work surface is one white panel on it, and everything inside is small, even and close to monochrome. Hierarchy comes from weight, colour and space; text size barely changes.

Light theme only.

In this document "she" is the persona that is running, and "the owner" is the person who runs the instance and uses the console.

## Colors

- **Surfaces**: `canvas` carries the page and the navigation rail, `paper` the work surface, lists and controls, `layer` a card on the work surface, `inset` a selected row or a well.
- **Text**: `ink` for content, `graphite` for descriptions and secondary values, `faint` for table headers and placeholders.
- **Blue is a state**: `accent` marks focus, a switch or checkbox that is on, the text selection and the filled part of a `Meter`. Primary buttons are near-black (`contrast`), one per view where possible.
- **Status colours** appear only for real states, as a 6px dot with a word (`StatusDot`). A kind or a plain fact is grey: a `Tag`, or graphite text in a table column. The tinted fills belong to `InlineBanner` alone.
- **Charts** use one blue, `accent`, for what the chart is about, and `chart-rest` for the part it is read against: her messages over the ones received, new input over cached. A third part is `contrast`. No other hues.

## Typography

- One sans family with a tight `px` scale: 15 for the titles of a page and its sections, 13 everything else, 12 captions and the second line of a row, 11 badges, 21 for the overview's headline, 20 for figures in cards, 14 for what she wrote herself.
- Body weight is 440. **One emphasis weight, 530.** Chinese falls to the nearest weight the installed font has. Never add a bolder one.
- Model names and IDs are sans. Monospace is for prompts, JSON and XML only, and its stack names the Chinese fonts so Chinese in a prompt stays readable.
- `tabular-nums` for times, token counts and other compared figures, not for names or IDs (it widens Inter's hyphen).

## Layout

- `>= 768px`: a 224px rail that can be hidden (remembered per device), beside the white panel with an 8px gap to the window. A 48px bar on the panel shows group and page, with the unread-notification pill on the right; the content scrolls under it, up to 1144px wide.
- The rail (`src/nav.ts`, `src/components/Rail.tsx`) has single pages with an icon and sections with an icon, whose pages hang off a thin line without icons. A section closes on click (remembered per device) and opens again when you go to one of its pages.
- `< 768px`: the page itself scrolls under a sticky bar, and the rail becomes a drawer.
- Blocks of a page stand 24px apart and sections 44px (`page-stack`).
- Settings are one centred 960px column.
- 对话记录 fills the panel instead of scrolling with it: a 260px list of chats beside one chat's transcript, each with its own scroll. Below `md` they are two screens with a way back. While something stands in the search field over the list, the messages that say it take the list's place: in rows like the chats', with the words in ink and medium weight instead of a colour. A row opens the message in its turn, and the results stay to step through.
- 角色设定 is a grid of cards, one per character: the picture of its bot account, the first lines of its prompt, the chats it is in, and under them only what is out of the ordinary, such as unsaved edits or a workspace that does not answer. A card opens the character's own page: tabs over one set of edits, each with its own address (`#/personas/<id>/judgment`), and a bar at the bottom of the window that saves all of them together and says when the chats will start anew. Edits stay while another page is open. Settings hardly anyone needs stand behind 「更多：…」, which names them and is open when one of them is not at its default.
- 模型组合: what a role sets besides its models, such as 「查资料时思考至少」, stands under them, and the list shows it only when it is not at its default.
- 表情包 is a list beside a 272px side column: one tab per pack over its stickers, and on the right the forms that add, or the sticker or pack being edited. Below `lg` the forms that add are under the list, and a sticker or pack opens in the sheet of `DetailPane`. The list shows still thumbnails; a sticker plays only when pointed at, focused or opened, because dozens of large GIFs at once stutter.

## Elevation & Depth

Edges are half-pixel rings in the shadow (`shadow-control`, `shadow-raised`, `shadow-floating`, `shadow-overlay`), so white controls and lists stay crisp on grey. Menus use `floating`, dialogs `overlay`. No blur, and no gradient but the short fade over the `Composer`, under which the transcript scrolls out.

## Components

Shared primitives live in `src/components/ui/`.

- `PageHeader`: title with the number of items in grey after it (`count`), a visible description, actions on the right. The primary button that adds an item stands there, and moves into the `EmptyState` while there is none.
- `Frame`: one titled section, its title outside the container. `body` picks the container: `card` (grey, for forms and figures), `list` (white rows that bring their own padding), `table` (a `data-table` with a grey header over raised white rows). `count` puts the number of items in grey after the title. `toolbar` holds filters and forms between the title and the container. Empty and loading states use `card`. Its title is 15px on a page and 13px in a sheet.
- A list of things the owner manages is one table (characters are cards, since they are few and are told apart by their text): a 28px avatar or tile, the name, and a 12px second line; then the facts; then a `Switch` for on and off; then `RowMenu`. Below `md` or `sm` the facts move under the name.
- `RowMenu` (`src/components/RowMenu.tsx`): the ⋯ at the end of a row, with text-only items of 28px. Its menu is `MenuButton` (`src/components/menu.tsx`), which any other button that offers a choice uses too. An item that asks first ends in 「…」 and opens a `ConfirmDialog`. Nothing in it is red. A single action keeps its own icon button.
- A short form, to add an item or to edit one, opens in the sheet of `DetailPane`, so the list keeps its place. The long form of 模型组合 stands on the page, and that of 角色设定 is a page of its own. When what a form lists can be long, as the skills of a GitHub link can, its buttons stay at the bottom of the sheet.
- `SearchInput`: a search field with its magnifier. `RefreshButton`: the square button that turns while loading.
- `Meter`: an 8px bar in two pieces with a gap, the share in `accent`. The number always stands beside it.
- `UploadStatus` with `useUpload` (`src/components/upload.tsx`): how far a file has come, right above the button that sent it, a 12px graphite line over a `Meter` with 「取消」 beside it. It shows after half a second, so a small file needs no bar. A connection that fails is tried again and only named in the line; a red banner stands for what the owner has to act on.
- `useFileDrop` (`src/components/use-file-drop.ts`): lets files be dropped on an element. The place that takes them has the focus outline while they are over it. A file dropped beside it does nothing, where the browser would open it and leave the page.
- `AttachButton`: the paperclip, in the `Composer` and in the form of a wakeup. Its menu offers 「上传文件」 and 「从工作区选择」. The second opens `WorkspaceFilePicker`, a window of 480 by 560px with the folders and files of the chat's workspace: a folder opens in place, a picture shows itself in a 36px square, and a file is ticked, also in several folders, until 「添加」 takes them all.
- `Modal` (`src/components/ui/dialog.tsx`): the window over the page that `WorkspaceFilePicker` and `MediaViewer` stand in. Escape and the area around it close it.
- `WorkspacePanel`: the files of a chat's workspace in the sheet, from the row menu in 对话接入: folders first, a picture opens in a new tab, anything else downloads. Files of the same name are only replaced after a question.
- `DetailPane` with `useDetailPane`: the detail of what is picked in a list. From `lg` it stands on the page beside the list; below `lg`, and at every width with `beside: false`, it opens in a sheet, so the list keeps its place.
  - The sheet is a 560px `layer` panel at the right edge with an 8px gap to the window, and fills a phone's screen. It slides in by 16px. Its close button, the area around it, Esc and the browser's back close it, and the list then shows the item last open. With unsaved changes the area around it does nothing.
  - Its 44px bar has the item's state or kind on the left (`status`), and on the right the arrows to the items before and after it (`useDetailPager`), which load the list's next page ahead of its end. Unsaved changes disable the arrows (`useUnsavedChanges`).
  - Under the bar stands the `DetailFrame`'s title at 15px with its description, then the sections, each under a hairline. A `Frame` has no box in the sheet, only its rows and tables do.
  - A form in it stays open once saved, and its button says 「已保存」.
- `Facts` and `Fact`: what is known about one thing, a line each, the label on the left in graphite and the value on the right.
- The app's mark is her face looking out of a box (`src/assets/`): the browser's tab, 40px at the top of the rail, 96px on the login page. The whole icon, with the name on the box, is only for sizes where the name can be read, as in the README.
- `Wordmark`: the name beside or under the mark, 20px high in the rail and 30px on the login page. It is drawn in coloured pixels after pi's own logo and icons, one colour a stroke and never the same one side by side, all of it on one grid. The π is as tall as the E. These four colours belong to the name alone and colour nothing else. `docs/images/wordmark.svg` is the same drawing for the README.
- The foot of the rail has the signed-in name with the picture of the login provider, or its first letter, then the link to the repository and the way out as icons.
- `Avatar` (`src/components/Avatar.tsx`): a round picture right before the name of a person or a bot, 16px in a line of text, 20px in a table, 24px beside a message, 28px in the list of users and beside a page's title, 32px beside two lines or a sheet's title. Without a picture it shows the first letter on grey, as groups always do, since QQ gives bots no picture of them. Only beside her own messages does it stand without a name.
- `TableBox`: the table container for a table that is not a Frame's body.
- 服务与密钥 opens a table row in place for its models.
- What deletes an open item is a ghost 「删除」 at the end of its title row and asks in a `ConfirmDialog`. The item after it then opens in its place, so that several can go in a row. What cannot be deleted, such as a sticker's picture in 媒体库, says why in a banner and asks nothing.
- Transcript (`src/pages/turns/`): what the model got and did, oldest at the top, in one 1080px column. A block of messages stops at 760px and her own bubble at 720px, so lines stay readable. It follows the habits of coding-agent transcripts.
  - What a request brought in is one `inset` block on the right (`InputBlock`): the messages it is about as body text, the history and the memories that came to mind as folded lines above them. Under it, in small text, why it came, 「2 条附注」 and when. A few words that end in an arrow (`MoreButton`) show the whole text under the mouse and open it below when pressed.
  - A message that was judged and left says 「没回 ›」 before its number. It opens to one sentence of reason, 「调整」 beside it, which leads to the setting behind it, and the raw record behind `{ }` (`ReasonLine`). Why a turn started opens the same way. Scores and thresholds show only in the record. All of it is off until 「显示回复原因」 in 系统设置 is on.
  - What the model did is on the left, straight on the page. Thinking and calls that follow each other fold into one sentence (`WorkGroup`): how often and how long it thought, what it did how many times, what failed. A single step stands as its own line instead, since nothing folds to show only one thing. Text is plain body text, and the turn ends with one line of figures.
  - The sentence opens into its steps along a thin line. A step is one quiet 28px line (`StepRow`): icon, title, a one-line preview in `faint`, how long a call took at the end; thinking has its time in the title, as the sentence does. Pointing at it turns the icon into the arrow; it opens in place.
  - It goes on while the owner looks (`useLive`): thinking, text and a call's arguments come in as the model writes them, and the last line says how long the turn has taken. Until a request takes them in, the chat's new messages stand at the end as an `inset` block. Under it stands what they wait for, such as 「排队中」, or nothing when they only come along with a later turn.
  - What comes in flows, at the price of about half a second. Text appears at an even speed however it came, and its newest words fade in (`StreamedText`). The running turn grows to its new height instead of jumping (`Eased`), so the line under it stands still. What an update puts somewhere else glides there from where it stood (`glide.ts`): the content as one, and messages that a request takes in from where they waited, while what waited with them fades. What follows a text that still flows, such as the result of a call, brings the rest of it along.
  - Only what comes in while the owner looks fades in (`useArrived`): what was loaded, and what came while the page was in the background, stands there at once. The dot beside 「正在回复」 at the end of the running turn breathes, and nothing else repeats.
  - A fold opens and closes over its height in 360ms (`Fold`), by hand or by itself. What folds by itself waits about a second, so that its end can be read.
  - Someone who scrolls up by any distance leaves the end at once, and from then on nothing they look at moves. With reduced motion, text, heights and places change without a transition and only short fades remain.
  - What folds stands open while nothing has followed it (`useFold`), counted apart for what goes into a request and what comes out. What the reader opened or folded stays that way, and nothing folds by itself while the view is away from the end.
  - Every call looks the same, `send_message` too. What reached the QQ chat stands under them on its own (`OwnMessage`), whichever call it came from: a message as a white raised bubble at 14px, a picture as itself. A message taken back later is a folded 「已撤回消息」 line where it was sent, and taking it back adds nothing more. What did not reach the chat adds nothing. So a bubble went to the chat, and plain text did not.
  - The system prompt is one folded line that opens into a few parts. A model or thinking level shows only where it changed; a new model shows with its level, changed or not, since the same level means something else on it. A failed attempt that was tried again folds into one line, and a request that only failed is that line itself. An answer in plain text goes out as a call that says 「自动转成发送」 before the time it took. One that never reached the chat folds into one grey line, 「未发送」 with its first words.
  - A failed step has a red icon and title and shows the first line of the error. A failed request that ended the turn is red as a whole, opened too, and no banner repeats it; a banner stands only for an error that no step shows, such as a timeout. Everything else is grey.
  - A picture or video in a message stands as itself, without its description (`MediaThumb`); a video shows its first frame under a play mark. A click opens it large in a frame over the page (`MediaViewer`), with its description, facts and links in a 320px column that scrolls on its own, below the media on a phone. Nothing plays until the owner presses play.
  - Under the transcript, in the same column, the owner writes to her (`Composer`): one white field that grows, with a paperclip and a round send button inside it, 6px from the edge. A single line ends in half circles around them, and more lines keep that radius (20px, 24px on touch screens). The placeholder names the key for a new line; on a touch screen, where Enter does that, there is none.
  - Files are added with the paperclip (`AttachButton`), pasted, or dropped anywhere on the chat, which is veiled under 「松开后添加到后台消息」 meanwhile. They stand over the text as `inset` tiles with a preview, the name and the size, and go up when the message is sent: the tile then shows the percentage, and the send button stops it. One chosen in the workspace says 「来自工作区」, and stays there when it is taken off the message. In the sent message (`OwnerText`) a picture stands as itself and any other file as a white pill that downloads it.
  - What is sent stands at the end as an `inset` block until its turn shows it: 「排队中」 with a way to take it back, or 「发送失败」 with the reason. Her answer is plain body text, which is why text without a call is never marked as unsent there.
  - What she wants to send to the chat in such a turn asks first (`SendApprovalBlock`): the message as it will look, in an `inset` bubble since it has not gone out, over 「要发到聊天里吗？」 with 「不发」 and 「发送」. Until it is answered the step says 「等你同意」, the turn has no running line, and the list of chats says 「等你同意发送」 in the warning colour.
- 运行总览 (`src/pages/overview/`): a wide column beside a 336px one, which goes under it below `xl`. Until the first chat is connected, the setup steps stand in place of the figures.
  - The headline is a sentence with the figure in it, such as 「发出 74 条消息」, over a line of facts and the state of each account. One switch picks what the headline and the chart are about, and one the time range of the page.
  - `BarChart` stands straight on the page: columns of at most 24px on a zero line, hairline marks, the times in an `inset` strip, the average and the legend under it. Pointing at a column, a tap or the arrow keys open a white bubble with its time and values, and screen readers get them as a list. `MiniBars` is the same in a table row, without marks.
  - The cards under it each lead to the page with the whole of it. A share has its number beside it, so it can be read off.
  - On the right are the last replies, under a strip with how long each of the last 40 took, and the unread notifications along a thin line.
- 更新 (`src/pages/updates.tsx`): while a new version is fetched, the buttons give way to a breathing dot with 「正在下载 0.1.6」, then 「正在重新启动」 while the server is away. The page loads itself anew once the new version answers.
- `LinkButton`: an address that looks like a `Button`. `GithubLink`: an underlined one in a text or a list of facts.
- 用户与群组 has one tab per bot account (`SegmentedToggle`), as each account meets its own people and groups.
- `FilterSelect`: a labelled `Select` that narrows a list, beside the search field.
- `ModelName`: a model as `service / model`, with the service's name and never its id.
- `MessageList`: chat messages wherever they appear, also the source of a memory, not their XML.
- A number field shows its default only while it differs from it, beside 「恢复默认」.
- A threshold is a `Slider` from 少 to 多 without its number, with a notch at the default. Under its description stands how often it lets something through in a day. While 唤醒, 继续对话 or 插话 is moved, 「少说的 38 条 ›」 opens the real messages it would change (`AnswerRow`).
- An address may name a setting of a character and a message, as in `#/personas/<id>/judgment/chimeThreshold/<message>`: the page scrolls there, marks the setting for a moment and shows what becomes of the message.
- `SettingGroup` and `SettingRow`: label and visible description on the left, control on the right. With `compact`, for narrow controls, a phone keeps the label and the control on one line and puts the description under them.
- Controls are 28px (`sm` 24px, `icon` square) and grow on coarse pointers; inputs are 16px below `sm` so iOS does not zoom.

## Do's and Don'ts

- **Do** put a description on the page when it helps to choose a value; keep `HelpTip` for details beside a dense form.
- **Do** mask all persisted keys and secrets in every view.
- **Don't** put a `list` or `table` inside a `card`, or add a border around a container that already has a ring.
- **Don't** use coloured fills, stripes or icons for decoration, or a coloured tag for anything.

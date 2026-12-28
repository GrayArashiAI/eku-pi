import { parentPort } from 'node:worker_threads';
import { extractPage, extractShareInfo } from './html-text.js';
import type { PageAnswer, PageJob } from './page-extractor.js';
import { SafeFetchError } from './safe-fetch.js';

/** The worker thread behind PageExtractor: it answers each job with 'started', then its outcome. */
const port = parentPort;
if (!port) throw new Error('page-worker runs only as a worker thread');

const post = (answer: PageAnswer): void => port.postMessage(answer);

function answerOf({ page, limits }: PageJob): PageAnswer {
  // The copied body arrives as a plain Uint8Array.
  const body = Buffer.from(page.body.buffer, page.body.byteOffset, page.body.byteLength);
  const res = { ...page, body };
  try {
    return { type: 'done', page: extractPage(res, limits), share: extractShareInfo(res) };
  } catch (err) {
    if (!(err instanceof SafeFetchError)) throw err;
    return { type: 'failed', reason: err.reason, message: err.message };
  }
}

port.on('message', (job: PageJob) => {
  post({ type: 'started' });
  post(answerOf(job));
});

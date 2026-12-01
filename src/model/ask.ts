/** The model call as the engine sees it (Ask): a prompt, an input, a purpose and images in; the parsed answer out. */
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { DirectOpenAIModels, directLedger } from './openai-client.js';
import { openAIRedact } from '../common/redact.js';
export type Ask = (
  prompt: string,
  input: any,
  purpose: string,
  images?: { id: string; path: string }[],
) => Promise<any>;
export const v8OutputBudget = (purpose: string) =>
  purpose === 'plan' || purpose === 'plan-repair' ? 8192 : 4096;
export function v8Model(
  out: string,
  runId: string,
  cap: number,
  calls: number,
  signal: AbortSignal,
) {
  const model = new DirectOpenAIModels(runId, cap, calls, signal);
  let serial = 0;
  const ask: Ask = async (prompt, input, purpose, images = []) => {
    const id = serial++;
    await mkdir(out + '/model', { recursive: true });
    await writeFile(
      `${out}/model/${id}-input.json`,
      openAIRedact(JSON.stringify({ prompt, input, images }, null, 2)),
      { mode: 0o600 },
    );
    const content: any[] = [{ type: 'text', text: JSON.stringify(input) }];
    for (const image of images)
      content.push(
        { type: 'text', text: 'Evidence image ' + image.id },
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/png;base64,' + (await readFile(image.path)).toString('base64'),
          },
        },
      );
    const raw = await model.completion(
      'planner',
      [
        { role: 'system', content: prompt + '\nReturn a compact valid JSON object only.' },
        { role: 'user', content },
      ],
      'v8-' + purpose,
      { maxTokens: v8OutputBudget(purpose), responseFormat: { type: 'json_object' } },
    );
    await writeFile(
      `${out}/model/${id}-response.json`,
      openAIRedact(JSON.stringify(raw, null, 2)),
      { mode: 0o600 },
    );
    if (raw.status === 'incomplete' || raw.incomplete_details)
      throw Error('Model output incomplete; no action executed');
    return JSON.parse(raw.choices[0].message.content);
  };
  return {
    ask,
    usage: () => {
      const { entries, ...usage } = directLedger.summary(runId);
      return { ...usage, basis: 'provider-token-accounting-not-invoice' };
    },
  };
}

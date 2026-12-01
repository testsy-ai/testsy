/** Every model call of a run goes through here: the call limit, the conventions added to prompts, secrets kept out, one retry on a timeout. */
import { type Ask } from '../model/ask.js';
import { v12Conventions } from '../protocol/decision.js';
import { hasRegisteredSecrets, openAIRedact } from '../common/redact.js';
import {
  type RunBasics,
  type ModelCalls,
  type SiteLog,
  type Evidence,
  type Actors,
} from './context.js';

export const ACTOR_REVIEW_NOTE =
  ' This run has several actors (input.actors: name, role, isolation, session); every trace step and capture carries the actor that performed it. An actor whose isolation is "context" acts in its own browser context with its own cookies and storage, never shared with another actor: a requirement that something be done or seen in a separate, signed-out, anonymous or second session is satisfied by that actor\'s steps and observations, with no further evidence about cookies or sessions needed — judge what its page shows as what such a visitor sees. An actor whose isolation is "tab" shares the browser context (and cookies) of the other tab actors.';

export const VERIFY_NOTE =
  'Captures with source=browser hold the exact rendered text or form value that the engine read from the DOM element whose bounding box is the capture bbox on the cited screenshot; the model did not transcribe them. Treat the value as the engine reading, and confirm from the crop that this element is visibly rendered as that content where legible. Text that is not visibly rendered in the cited pixels is not proof of display. Do not return corrections for source=browser captures: they are not transcriptions. If a DOM reading contains more text than the pixels show (for example a repeated identifier from an adjacent element), say so in the reason and judge the requirement on the visible content.  Status semantics: mismatch means the APPLICATION showed a result that contradicts the requirement (e.g. a wrong value, a filter that is active but not honoured). If the tester simply did not complete a required action or setting (a field not set, a filter never applied, a page never opened), that is missing evidence of the requirement, not a mismatch. A requirement to set or choose a value is met when the evidence shows the control holding that value at the point the request needs it, even if it already held that value and no action changed it (a default that matches the request); do not demand an action just to set a value that is already in place. Action receipts and actual.modality say how input reached the page: touch (emulated finger input on a touch device, e.g. a tablet), mouse, or keyboard. Modality mouse means the device has no touch screen: there a click is the tap a request asks for. Trace entries with op=probe are deterministic engine readings (actual.readings) of a URL parameter or an element property at that moment; treat each value as exact state, but a probe does not show what was visibly displayed.';

export const makeAsk =
  (run: RunBasics & ModelCalls & SiteLog & Evidence & Actors): Ask =>
  async (p, i, purpose, images) => {
    // UI inspections run in the background with their own small budget; they never use the test's call budget.
    run.guard();
    if (purpose === 'ui-inspection') run.uiCalls++;
    else if (run.calls - run.uiCalls >= run.request.maxModelCalls)
      throw Error('Model call limit reached');
    run.calls++;
    const id = run.calls;
    let prompt = v12Conventions(purpose === 'verify' ? VERIFY_NOTE + p : p); // value conventions (closing full stop, text shown inside a longer message)
    // multi-actor runs: the verifier and the final review learn who the actors are and how they are isolated. An actor
    // with isolation `context` acts in its own browser context (own cookies and storage, nothing shared with other actors),
    // so "a separate / signed-out / anonymous session" is established by that actor's steps — the engine made it so — and
    // needs no on-page proof of absent cookies. Without this the reviewer asked the run to prove what it could not show.
    if (
      run.actors.length > 1 &&
      (purpose === 'verify' || purpose === 'final-consistency') &&
      i &&
      typeof i === 'object' &&
      !Array.isArray(i)
    ) {
      prompt += ACTOR_REVIEW_NOTE;
      i = {
        ...i,
        actors: run.actors.map((a) => ({
          name: a.name,
          role: a.role,
          isolation: a.isolation,
          session:
            a.isolation === 'context'
              ? 'its own browser context: separate cookies and storage, shared with no other actor — a separate, signed-out session by construction'
              : "a tab in the run's shared browser context (cookies shared with the other tab actors)",
        })),
      };
    }
    // the verifier and the final review see the page errors of the site's own code (what broke, after which step).
    if (
      (purpose === 'verify' || purpose === 'final-consistency') &&
      i &&
      typeof i === 'object' &&
      !Array.isArray(i) &&
      run.pageErrors.some((e) => e.firstParty)
    )
      i = {
        ...i,
        pageErrors: run.pageErrors
          .filter((e) => e.firstParty)
          .slice(0, 8)
          .map((e) => ({
            error: e.summary.slice(0, 300),
            afterStep: e.step,
            ...(e.count > 1 ? { times: e.count } : {}),
          })),
        pageErrorsNote:
          "pageErrors are uncaught JavaScript errors of the site's own code the browser reported, with the step before each: facts about the site. A requirement that a step works, or that the page shows no errors, is not met when its step broke on one.",
      };
    // `at` = ms since the run started, so a run's calls and the engine work between them can be laid on one timeline
    //.
    await run.save(`call-${id}-input.json`, {
      purpose,
      at: Date.now() - run.started,
      prompt,
      input: i,
      images,
      inputBytes: Buffer.byteLength(JSON.stringify(i)),
    });
    const began = Date.now();
    // A page that echoes a credential back (rare) must not carry it to the provider: scrub registered secrets from the input.
    if (hasRegisteredSecrets()) i = JSON.parse(openAIRedact(JSON.stringify(i)));
    try {
      // Provider request timeouts (the locked V11 client allows 60 s per request and does not retry transport errors):
      // one slow response used to end the run as an engine failure, and the platform then re-ran the whole job
      // (2026-10-19 benchmark, jbhifi warm). Retry such a call once, at most twice per run; the budget guards still apply
      // (the timed-out call keeps its reservation as an unknown charge).
      let value: any;
      for (let attempt = 0; ; attempt++) {
        try {
          value = await run.underlying(prompt, i, purpose, images);
          break;
        } catch (e) {
          if (
            !/TimeoutError|aborted due to timeout/i.test(String(e)) ||
            run.controller.signal.aborted ||
            attempt >= 1 ||
            run.modelTimeoutRetries >= 2
          )
            throw e;
          run.modelTimeoutRetries++;
          run.recoveries.push({
            at: new Date().toISOString(),
            reason: 'model-timeout-retry',
            purpose,
            call: id,
            error: String(e).slice(0, 200),
          });
          run.guard();
        }
      }
      // Engine-read (DOM) captures are deterministic readings: a verifier "correction" of one is kept as a
      // readback note but never validated as a transcription correction, which only exists for vision captures.
      if (
        purpose === 'verify' &&
        value &&
        typeof value === 'object' &&
        Array.isArray((value as any).corrections)
      ) {
        const suppliedCaptures: any[] = Array.isArray(i?.captures) ? i.captures : [];
        const vision = new Set(
          suppliedCaptures.filter((c) => c.source === 'screenshot').map((c) => c.id),
        );
        const keep = (value as any).corrections.filter((c: any) => vision.has(c?.captureId)),
          dropped = (value as any).corrections.filter((c: any) => !vision.has(c?.captureId));
        if (dropped.length) {
          await run.save(`call-${id}-dom-readbacks.json`, {
            purpose,
            note: 'Verifier readbacks of engine-read DOM captures; not applied as corrections',
            readbacks: dropped,
          });
          value = { ...(value as any), corrections: keep };
        }
      }
      await run.save(`call-${id}-output.json`, {
        purpose,
        at: began - run.started,
        elapsedMs: Date.now() - began,
        value,
      });
      run.guard();
      return value;
    } catch (e) {
      await run.save(`call-${id}-error.json`, {
        purpose,
        at: began - run.started,
        elapsedMs: Date.now() - began,
        error: openAIRedact(String(e)),
      });
      throw e;
    }
  };

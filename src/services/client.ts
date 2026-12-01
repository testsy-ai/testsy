/** services client: the engine's only knowledge of email, SMS, calls and customer HTTP endpoints.
 * Every service lives behind one run-scoped contract on the platform; the engine fetches the run's catalog at start,
 * exposes each (service, action) to the controller as a tool, forwards a `service` operation as one HTTP call and
 * records the exchange in `<out>/services/svc<n>.json` (svc, not s: s<n> are the run's screenshots/views, and a cited
 * exchange must never be read as a screenshot). No provider logic, no parsing of messages: the service-agent
 * answers the controller's prompt and returns deterministic `extracted` values plus an evidence reference.
 *
 *   QA_SERVICES_URL   this job's services URL, already job-scoped like QA_CREDENTIALS_URL: the catalog is GET {url},
 *                     a call is POST {url}/{service}/{action}. Containers: http://control.internal/v1/jobs/<id>/services
 *                     (doorway); Mac/Linux runners: https://services-test-engine.testsy.dev/jobs/<id>/services.
 *   QA_LIVE_TOKEN     the job's temporary credential (same bearer as the credentials doorway); OPENAI_API_KEY fallback for local runs
 *   no QA_SERVICES_URL: the request's own `services` catalog is used (offline/local) and calls fail with a clear error,
 *                     unless QA_SERVICES_URL is set by the test to a fake endpoint.
 * The mobile engine uses this module through its runtime bridge; it has no engine-specific imports. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const serviceCatalogEntry = z
  .object({
    service: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'service name'),
    actions: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, 'action name'),
            description: z.string().min(1).max(600),
          })
          .strict(),
      )
      .min(1)
      .max(20),
    identity: z.record(z.string().max(80), z.string().max(300)).optional(),
  })
  .strict();
export const serviceCatalogSchema = z.array(serviceCatalogEntry).max(20);
export type ServiceCatalog = z.infer<typeof serviceCatalogSchema>;

/** The platform's answer, identical for every service. */
export const serviceResponseSchema = z
  .object({
    ok: z.boolean(),
    answer: z.string().max(4000).default(''),
    extracted: z
      .object({
        links: z.array(z.string().max(2000)).max(20).optional(),
        codes: z.array(z.string().max(80)).max(20).optional(),
        fields: z.record(z.string().max(80), z.string().max(1000)).optional(),
      })
      .strict()
      .default({}),
    evidence: z
      .object({
        id: z.string().max(120),
        kind: z.enum(['email', 'sms', 'call', 'http', 'other']).default('other'),
        summary: z.string().max(1000).default(''),
      })
      .strict()
      .optional(),
    error: z.string().max(1000).optional(),
  })
  .strict();
export type ServiceResponse = z.infer<typeof serviceResponseSchema>;

export type ServiceRequest = {
  service: string;
  action: string;
  prompt: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
};
export type ServiceExchange = {
  id: string;
  service: string;
  action: string;
  prompt: string;
  params: Record<string, unknown>;
  startedAt: string;
  elapsedMs: number;
  response: ServiceResponse;
  decision?: string | null;
};

export const SERVICE_DEFAULT_TIMEOUT_MS = 120000,
  SERVICE_MAX_TIMEOUT_MS = 600000,
  SERVICE_MAX_CALLS = 40;

export type ServiceSource = { base: string; token: string } | null;
export function serviceSource(env: NodeJS.ProcessEnv = process.env): ServiceSource {
  const base = (env.QA_SERVICES_URL ?? '').trim().replace(/\/+$/, '');
  if (!base) return null;
  const token = (env.QA_LIVE_TOKEN ?? env.OPENAI_API_KEY ?? '').trim();
  return { base, token };
}

/** The run's catalog: the platform's when a source is configured (it wins over the request), else the request's own. */
export async function loadServiceCatalog(
  runId: string,
  requested: ServiceCatalog,
  source: ServiceSource,
  fetchImpl: typeof fetch = fetch,
): Promise<{ catalog: ServiceCatalog; origin: 'platform' | 'request' | 'none' }> {
  if (source) {
    const res = await fetchImpl(source.base, {
      headers: { Authorization: `Bearer ${source.token}` },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404 && requested.length === 0) return { catalog: [], origin: 'none' };
    if (!res.ok) throw Error(`Service catalog could not be loaded (HTTP ${res.status})`);
    const body = (await res.json()) as any;
    const catalog = serviceCatalogSchema.parse(Array.isArray(body) ? body : (body?.services ?? []));
    return { catalog, origin: 'platform' };
  }
  return {
    catalog: serviceCatalogSchema.parse(requested),
    origin: requested.length ? 'request' : 'none',
  };
}

/** What the controller sees: one tool per (service, action), plus the identities it may type into forms. */
export function serviceTools(catalog: ServiceCatalog) {
  return catalog.flatMap((s) =>
    s.actions.map((a) => ({ service: s.service, action: a.name, description: a.description })),
  );
}
export function serviceIdentities(catalog: ServiceCatalog) {
  return Object.fromEntries(
    catalog
      .filter((s) => s.identity && Object.keys(s.identity).length)
      .map((s) => [s.service, s.identity!]),
  );
}

export class ServiceClient {
  readonly exchanges: ServiceExchange[] = [];
  private dir: string;
  constructor(
    readonly runId: string,
    readonly catalog: ServiceCatalog,
    out: string,
    readonly source: ServiceSource,
    readonly signal?: AbortSignal,
    readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.dir = join(out, 'services');
  }
  get tools() {
    return serviceTools(this.catalog);
  }
  get identities() {
    return serviceIdentities(this.catalog);
  }
  has(service: string, action: string) {
    return this.catalog.some(
      (s) => s.service === service && s.actions.some((a) => a.name === action),
    );
  }
  /** One call. Never throws for a service-side failure: the exchange records ok=false and the controller reads the error. */
  async call(req: ServiceRequest, decision: string | null = null): Promise<ServiceExchange> {
    const id = 'svc' + (this.exchanges.length + 1),
      startedAt = new Date().toISOString(),
      began = Date.now();
    const params = req.params ?? {},
      timeoutMs = Math.min(
        Math.max(1000, req.timeoutMs ?? SERVICE_DEFAULT_TIMEOUT_MS),
        SERVICE_MAX_TIMEOUT_MS,
      );
    let response: ServiceResponse;
    try {
      if (!this.has(req.service, req.action))
        throw Error(
          `Unknown service action ${req.service}.${req.action}: this run offers ${this.tools.map((t) => t.service + '.' + t.action).join(', ') || 'no services'}`,
        );
      if (this.exchanges.length >= SERVICE_MAX_CALLS)
        throw Error(`Service call limit reached (${SERVICE_MAX_CALLS} per run)`);
      if (!this.source)
        throw Error(
          'No service endpoint for this run (QA_SERVICES_URL unset): services are listed but cannot be called',
        );
      const controller = new AbortController(),
        timer = setTimeout(
          () => controller.abort(Error('Service call timed out after ' + timeoutMs + ' ms')),
          timeoutMs + 5000,
        );
      const stop = () => controller.abort(Error('Run stopped'));
      this.signal?.addEventListener('abort', stop, { once: true });
      try {
        const res = await this.fetchImpl(
          `${this.source.base}/${encodeURIComponent(req.service)}/${encodeURIComponent(req.action)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.source.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ prompt: req.prompt, params, timeoutMs }),
            signal: controller.signal,
          },
        );
        const text = await res.text();
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          throw Error(
            `Service ${req.service}.${req.action} returned a non-JSON response (HTTP ${res.status})`,
          );
        }
        if (!res.ok)
          throw Error(
            `Service ${req.service}.${req.action} failed (HTTP ${res.status}): ${String((body as any)?.error ?? text).slice(0, 300)}`,
          );
        response = serviceResponseSchema.parse(body);
      } finally {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', stop);
      }
    } catch (e) {
      response = {
        ok: false,
        answer: '',
        extracted: {},
        error: String((e as any)?.message ?? e).slice(0, 1000),
      };
    }
    const exchange: ServiceExchange = {
      id,
      service: req.service,
      action: req.action,
      prompt: req.prompt,
      params,
      startedAt,
      elapsedMs: Date.now() - began,
      response,
      decision,
    };
    this.exchanges.push(exchange);
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, id + '.json'), JSON.stringify(exchange, null, 2));
    return exchange;
  }
  /** Controller-facing summary of past exchanges (short) and verifier-facing evidence records (citable by id). */
  summaries() {
    return this.exchanges.map((x) => ({
      id: x.id,
      service: x.service,
      action: x.action,
      ok: x.response.ok,
      answer: x.response.answer.slice(0, 200),
      ...(x.response.error ? { error: x.response.error.slice(0, 200) } : {}),
    }));
  }
  evidence() {
    return this.exchanges.map((x) => ({
      id: x.id,
      kind: 'service',
      service: x.service,
      action: x.action,
      prompt: x.prompt,
      ok: x.response.ok,
      answer: x.response.answer,
      extracted: x.response.extracted,
      ...(x.response.evidence ? { evidence: x.response.evidence } : {}),
      ...(x.response.error ? { error: x.response.error } : {}),
      at: x.startedAt,
    }));
  }
}

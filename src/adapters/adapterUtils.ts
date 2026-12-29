import type {
  AdapterSendOutcome,
  ChannelAdapter,
  NormalizedWebhookReceipt,
  RenderedChannelMessage,
} from './channelAdapters.ts';
import type {
  Channel,
  NotificationPayload,
  NotificationTemplate,
  ProviderMode,
  RecipientInfo,
  SimulationMode,
} from '../shared/types.ts';

export type FetchLike = typeof globalThis.fetch;

export async function parseJsonResponseBody(res: Response): Promise<Record<string, unknown>> {
  const bodyText = await res.text();
  if (!bodyText) return {};
  try {
    const parsed: unknown = JSON.parse(bodyText);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { message: bodyText };
  } catch {
    return { message: bodyText };
  }
}

export function classifyTransportException(
  err: unknown,
  providerLabel: string,
  codePrefix: string,
  latencyMs: number
): AdapterSendOutcome {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);

  if (name === 'TimeoutError' || name === 'AbortError' || msg.toLowerCase().includes('timeout')) {
    return {
      outcome: 'ERROR',
      errorClass: 'UNKNOWN',
      errorCode: `${codePrefix}_TIMEOUT_UNCERTAIN`,
      errorMessage: `${providerLabel} request timed out; delivery outcome uncertain: ${msg}`,
      latencyMs,
    };
  }

  return {
    outcome: 'ERROR',
    errorClass: 'TRANSIENT',
    errorCode: `${codePrefix}_NETWORK_ERROR`,
    errorMessage: `${providerLabel} network error: ${msg}`,
    latencyMs,
  };
}

export abstract class BaseDelegatingProviderAdapter implements ChannelAdapter {
  public abstract readonly channel: Channel;
  protected readonly mockAdapter: ChannelAdapter;
  protected readonly fetchFn: FetchLike;

  constructor(mockAdapter: ChannelAdapter, fetchFn: FetchLike = globalThis.fetch) {
    this.mockAdapter = mockAdapter;
    this.fetchFn = fetchFn;
  }

  public abstract getMode(): ProviderMode;

  public getContact(recipient: RecipientInfo): string | undefined {
    return this.mockAdapter.getContact(recipient);
  }

  public validateContact(contact: string): { valid: boolean; reason?: string } {
    return this.mockAdapter.validateContact(contact);
  }

  public renderPayload(
    recipient: RecipientInfo,
    payload: NotificationPayload,
    template?: NotificationTemplate
  ): RenderedChannelMessage {
    return this.mockAdapter.renderPayload(recipient, payload, template);
  }

  public abstract send(
    message: RenderedChannelMessage,
    simulationMode: SimulationMode,
    attemptNumber: number,
    idempotencyKey?: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<AdapterSendOutcome>;

  public abstract parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt;
}

import { z } from 'zod';
import { EventTargetSchema, ReceivedEventSchema, type BatchReceipt } from './event.js';
import type { RequestContext } from './common.js';

export const DecisionTagSchema = z.enum(['do', 'wait', 'record', 'trash']);

/** Candidate targets and their current state are supplied by their owner. */
export const RoutingRuleSchema = z.strictObject({
  target: EventTargetSchema,
  title: z.string().min(1).optional(),
  description: z.string().min(1),
  rules: z.array(z.string()).optional(),
  progress: z.string(),
  todo: z.array(z.string()),
});

export const DecisionInputSchema = z
  .strictObject({
    batch_id: z.string().min(1),
    events: z.array(ReceivedEventSchema),
    /** Last do judgment for this source conversation, not proof of completed execution. */
    last_advancement: z
      .strictObject({
        eventId: z.string().min(1),
        request_id: z.string().min(1),
        timestamp: z.iso.datetime({ offset: true }),
        body: z.json(),
        targets: z.array(EventTargetSchema).min(1),
        decided_at: z.iso.datetime({ offset: true }),
      })
      .optional(),
    routing_rules: z.array(RoutingRuleSchema).min(1),
    subscriptions: z.strictObject({
      subscribed: z.array(z.string()),
      available: z.array(z.string()),
    }),
    user_profile: z.string(),
    /** USER.md and verified enterprise identity, independent of Goal routing. */
    memory_profile: z.string().optional(),
  })
  .superRefine((input, ctx) => {
    const targets = input.routing_rules.map(({ target }) => JSON.stringify(target));
    if (new Set(targets).size !== targets.length) {
      ctx.addIssue({ code: 'custom', path: ['routing_rules'], message: 'Duplicate target' });
    }
    const ids = input.events.map(({ event }) => event.request_id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', path: ['events'], message: 'Duplicate request_id' });
    }
    input.events.forEach(({ event }, index) => {
      if (event.target && !targets.includes(JSON.stringify(event.target))) {
        ctx.addIssue({
          code: 'custom',
          path: ['events', index, 'event', 'target'],
          message: 'Explicit target must have a routing rule',
        });
      }
    });
  });

export const DecidedEventSchema = ReceivedEventSchema.extend({
  decision_result: z.strictObject({ target: EventTargetSchema, tag: DecisionTagSchema }),
});
export const DecidedEventsBatchSchema = z.strictObject({
  batch_id: z.string().min(1),
  events: z.array(DecidedEventSchema),
  memory_decisions: z
    .array(
      z.strictObject({
        request_id: z.string(),
        tag: z.enum(['record', 'trash']),
      }),
    )
    .optional(),
});
export const DecisionAnswersSchema = z.record(z.string(), DecisionTagSchema);

export type DecisionTag = z.infer<typeof DecisionTagSchema>;
export type RoutingRule = z.infer<typeof RoutingRuleSchema>;
export type DecisionInput = z.infer<typeof DecisionInputSchema>;
export type DecidedEventsBatch = z.infer<typeof DecidedEventsBatchSchema>;
export type DecisionAnswers = z.infer<typeof DecisionAnswersSchema>;

/** A classification question; its event/target mapping is owned by the host. */
export interface DecisionQuestion {
  id: string;
  request_id: string;
  target: RoutingRule['target'];
  instructions: string;
}
export interface DecisionContext {
  state: string;
  questions: readonly DecisionQuestion[];
  memoryQuestions?: readonly { id: string; request_id: string; instructions: string }[];
  memoryCriteria?: { record: string; trash: string };
}
/** Exact serialized request body, captured before transport. Headers are not part of this record. */
export interface DecisionRequest {
  body: string;
  /** Subsequent target batches in transport order; absent on single-request records. */
  additionalBodies?: string[];
}
export type DecisionRequestRecorder = (body: string) => Promise<void>;
export interface DecisionProvider {
  /** Can answer route choices and an independent memory choice in one request. */
  readonly supportsMemoryQuestion?: boolean;
  evaluate(
    context: DecisionContext,
    invocation?: DecisionInvocation,
    recordRequest?: DecisionRequestRecorder,
  ): Promise<DecisionAnswers>;
}

/** Trusted host metadata for scoped credentials and request attribution; never model input. */
export interface DecisionInvocation {
  request: RequestContext;
  batchId: string;
  sessionId: string;
}

export type DecisionFailureReason =
  | 'http_error'
  | 'input_too_large'
  | 'timeout'
  | 'connection_error'
  | 'invalid_response';

/** Safe diagnostics across the provider boundary; never contains response bodies or credentials. */
export class DecisionProviderError extends Error {
  constructor(
    readonly reason: DecisionFailureReason,
    readonly http_status?: number,
  ) {
    super(reason);
    this.name = 'DecisionProviderError';
  }
}

export type DecisionEvaluation =
  | { status: 'decided'; batch: DecidedEventsBatch }
  | {
      status: 'pending';
      input: DecisionInput;
      reason: DecisionFailureReason | 'provider_error';
      http_status?: number;
    };

/** The session layer durably accepts the entire batch, then routes each item by target. */
export interface DecidedEventsReceiver {
  accept(context: RequestContext, batch: DecidedEventsBatch): Promise<BatchReceipt>;
}

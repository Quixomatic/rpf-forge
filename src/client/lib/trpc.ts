import { createTRPCClient, httpBatchLink, httpSubscriptionLink, splitLink } from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';
import type { inferRouterOutputs } from '@trpc/server';
import type { ForgeRouter } from '../../server/trpc.ts';
import { csrfToken } from './utils';

/**
 * The tRPC client: queries and mutations over batched HTTP with the CSRF header; the one live `events`
 * subscription over SSE (EventSource can't send headers; the run cookie gates it and it is read-only).
 */
export const trpcClient = createTRPCClient<ForgeRouter>({
    links: [
        splitLink({
            condition: (op) => op.type === 'subscription',
            true: httpSubscriptionLink({ url: '/api/trpc' }),
            false: httpBatchLink({ url: '/api/trpc', headers: () => ({ 'x-forge-token': csrfToken() }) }),
        }),
    ],
});

export const { TRPCProvider, useTRPC } = createTRPCContext<ForgeRouter>();

export type RouterOutputs = inferRouterOutputs<ForgeRouter>;
export type ProjectRow = RouterOutputs['projects']['list'][number];
export type ChatSummary = RouterOutputs['chats']['list'][number];
export type ModelGroup = RouterOutputs['models'][number];
/** A plan as the card and the Build plan tab show it (server/plans.ts PlanView). */
export type PlanRow = RouterOutputs['plans']['list'][number];

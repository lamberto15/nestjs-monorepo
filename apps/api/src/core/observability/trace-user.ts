/**
 * Who made a request, on its trace (TRACE_USERS), as the authentication
 * guards left it on `request.user` (iam/auth's principal: a user, an API
 * client, a delegated caller), read once they ran. Its id: a uuid, or a
 * delegated caller's `<type>:<subject>`, whose subject is the module's
 * choice. Read by its shape: `core` imports nothing of `iam`.
 */
type TracedRequest = {
  user?: { id?: unknown; kind?: unknown; tenantId?: unknown } | null;
};

const text = (value: unknown) =>
  typeof value === 'string' ? value : undefined;

export const traceUser = (request: TracedRequest) => text(request.user?.id);

/** Nestrix's `context`: attributes of the request's span. */
export const traceContext = (request: TracedRequest) => ({
  'app.principal_kind': text(request.user?.kind),
  'tenant.id': text(request.user?.tenantId),
});

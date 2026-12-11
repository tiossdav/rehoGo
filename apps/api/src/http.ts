export class HttpError extends Error {
  constructor(public status: number, public code: string, message = code) {
    super(message);
  }
}

/** The request body as an object, whatever the client sent. */
export const body = (req: { body?: unknown }): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

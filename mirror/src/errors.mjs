// An error with the HTTP status the mirror answers with. Every handler maps
// this class to a small text body and leaves the response out of the cache.
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

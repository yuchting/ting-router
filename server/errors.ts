/** An expected failure whose code and message are safe to show to the client. */
export class AppError extends Error {
  override name = "AppError";
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

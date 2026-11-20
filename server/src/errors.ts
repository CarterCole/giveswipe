export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const bad = (message: string) => new HttpError(400, message);
export const notFound = (message = "not found") => new HttpError(404, message);
export const unauthorized = () => new HttpError(401, "unauthorized");

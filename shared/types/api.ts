export class ApiError extends Error {
  public statusCode: number;
  /** Optional machine-readable code for clients, e.g. "MFA_REQUIRED". */
  public code?: string;

  constructor(message: string, status: number = 500, code?: string) {
    super(message);
    this.statusCode = status;
    this.code = code;
    this.name = "ApiError";
  }
}

export type ApiResponse<T> = {
  success: boolean;
  data: T;
  message?: string;
};

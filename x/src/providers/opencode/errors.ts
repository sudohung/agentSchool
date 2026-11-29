export class OpencodeHttpError extends Error {
  constructor(message: string, readonly status: number, readonly body?: string) {
    super(message);
    this.name = 'OpencodeHttpError';
  }
}

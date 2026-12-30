import { z } from 'zod';

/** The message of an error, readable for wrong parameters too. */
export function paramsError(error: unknown): string {
  if (error instanceof z.ZodError) return `Invalid parameters: ${z.prettifyError(error).replaceAll(/\s*\n\s*/g, ' ')}`;
  return error instanceof Error ? error.message : String(error);
}

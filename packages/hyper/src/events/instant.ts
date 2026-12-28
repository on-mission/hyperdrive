import { z } from 'zod'

/** An instant: whole UTC milliseconds since the epoch. Formatted only where shown. */
export const instantSchema = z.number().int().nonnegative()

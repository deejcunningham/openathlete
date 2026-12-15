import { Injectable, OnModuleInit, Optional } from '@nestjs/common';

import { Prisma, PrismaClient, User } from '@openathlete/database';

/**
 * Columns no query returns unless it selects them: a response built from a
 * whole user row can then never carry the password hash or the device's
 * push token. Password checks and push delivery select them explicitly.
 */
const OMIT = {
  user: { password: true, pushToken: true },
} as const satisfies Prisma.GlobalOmitConfig;

type ClientOptions = Omit<Prisma.PrismaClientOptions, 'omit'>;

/** A user row as queries return it, without the omitted columns. */
export type UserRow = Omit<User, keyof typeof OMIT.user>;

/**
 * Lets a query on events see the hidden ones too, such as activities merged
 * into another: `{ ...where, ...WITH_HIDDEN }`, or `{ event: WITH_HIDDEN }`
 * on activities. Imports need it, to find what they already saved. An empty
 * filter matches every row: naming `hidden` is what lifts the default.
 */
export const WITH_HIDDEN = { hidden: {} } satisfies Prisma.EventWhereInput;

const READS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

/** Whether a where clause says anything about `hidden`, at any depth */
function mentionsHidden(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(mentionsHidden);
  return Object.entries(value).some(
    ([key, nested]) => key === 'hidden' || mentionsHidden(nested),
  );
}

/** A read's arguments, with the hidden rows left out unless it asks for them */
function withoutHidden<A>(operation: string, args: A, condition: object): A {
  const given = args as { where?: { AND?: unknown } } | undefined;
  if (!READS.has(operation) || mentionsHidden(given?.where)) return args;
  const where = given?.where ?? {};
  const and =
    where.AND === undefined
      ? []
      : Array.isArray(where.AND)
        ? where.AND
        : [where.AND];
  return { ...given, where: { ...where, AND: [...and, condition] } } as A;
}

@Injectable()
export class PrismaService
  extends PrismaClient<{ omit: typeof OMIT }>
  implements OnModuleInit
{
  // Nest builds it without options; integration tests pass a database URL
  constructor(@Optional() options?: ClientOptions) {
    super({ ...options, omit: OMIT });
    // Hidden events stay out of every read, totals and lists alike, unless
    // the query asks for them (WITH_HIDDEN): forgetting it in an import
    // fails loudly on the external id, never counts an activity twice
    return this.$extends({
      query: {
        event: {
          $allOperations: ({ operation, args, query }) =>
            query(withoutHidden(operation, args, { hidden: false })),
        },
        eventActivity: {
          $allOperations: ({ operation, args, query }) =>
            query(withoutHidden(operation, args, { event: { hidden: false } })),
        },
      },
    }) as unknown as this;
  }

  async onModuleInit() {
    await this.$connect();
  }
}

/** The client inside `$transaction`, with the same omitted columns. */
export type PrismaTx = Omit<
  PrismaService,
  | '$connect'
  | '$disconnect'
  | '$on'
  | '$transaction'
  | '$extends'
  | 'onModuleInit'
>;

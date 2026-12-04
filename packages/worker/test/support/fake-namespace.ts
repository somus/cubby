/** A Durable Object namespace whose ids are names and whose stubs `get` builds for each id. */
export const fakeNamespace = <T>(get: (id: string) => T) =>
  ({
    get: (id: DurableObjectId) => get(id as unknown as string),
    idFromName: (name: string) => name as unknown as DurableObjectId,
  }) as unknown as DurableObjectNamespace;

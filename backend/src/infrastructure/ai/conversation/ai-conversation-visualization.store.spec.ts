import { RedisAiConversationVisualizationStore } from './ai-conversation-visualization.store';

describe('short-lived answer-specific animation', () => {
  const key = {
    conversationId: 2,
    questionUuid: 'round-uuid',
    contentVersion: 3,
    answerMessageId: 4,
  };
  const animation = {
    version: 1,
    kind: 'PART_LOOKUP',
    partId: 'reticle_arm',
    isFault: null,
    stage: null,
    steps: [],
  } as const;

  it('stores pure animation with TTL and prevents an old answer key or expired value from being read', async () => {
    const saved = new Map<string, string>();
    const redis = {
      set: jest.fn((k: string, v: string) => saved.set(k, v)),
      get: jest.fn((k: string) => saved.get(k) ?? null),
    };
    const store = new RedisAiConversationVisualizationStore(
      redis as never,
      { get: () => 60 } as never,
    );
    await expect(store.saveAnimation(key, animation)).resolves.toBe(true);
    expect(redis.set).toHaveBeenCalledWith(
      'ai:conv:visual:2:round-uuid:3:animation:4',
      JSON.stringify(animation),
      'EX',
      60,
    );
    await expect(store.loadAnimation(key)).resolves.toEqual(animation);
    await expect(store.loadAnimation({ ...key, answerMessageId: 99 })).resolves.toBeNull();
    await expect(store.loadAnimation({ ...key, conversationId: 99 })).resolves.toBeNull();
    saved.clear();
    await expect(store.loadAnimation(key)).resolves.toBeNull();
  });
});

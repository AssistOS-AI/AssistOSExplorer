export const robot = { id: 'robot-123', name: 'Ada', codingAgents: ['claude', 'pi'] };
export const pair = { robotId: robot.id, codingAgent: 'claude' };
export const target = { ...pair, model: 'sonnet' };
export const models = [{ id: 'sonnet', label: 'Sonnet' }];
export const catalog = {
    loadRobots: async () => [robot],
    loadModels: async () => models,
};

// A target is always selected as a unit. Robot names can change, so only the registry id identifies a robot.
export const OPINION_AGENTS = Object.freeze(['claude', 'pi']);
export const AI_OFF = Object.freeze({ robotId: null, codingAgent: null, model: null });

export function validRobotId(id) {
    return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{2,63}$/.test(id);
}

export function validModel(codingAgent, model) {
    if (typeof model !== 'string' || model.length > 264 || /^(?:default|auto)$|^soul[-_]gateway\//i.test(model)) return false;
    // Pi advertises provider/model pairs. Claude's CLI advertises native ids, including family names.
    if (codingAgent === 'pi') return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9._+/@-]*$/.test(model);
    return codingAgent === 'claude' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\[1m\])?$/.test(model);
}

export function aiTarget(ai) {
    if (!validRobotId(ai?.robotId) || !validModel(ai.codingAgent, ai.model)) return null;
    return { robotId: ai.robotId, codingAgent: ai.codingAgent, model: ai.model };
}

import { fail, robotId } from './robot-paths.mjs';

// Validate at the resident boundary even when the caller's published schema has filtered its input.
export function validateSecurityOpinion(input, now = Date.now()) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).sort().join(',') !== 'agent,deadline,model,prompt,robotId') {
        throw fail('INVALID_INPUT', 'Invalid security opinion request');
    }
    robotId(input.robotId);
    const { agent, model, prompt, deadline } = input;
    if (!['claude', 'pi'].includes(agent) || typeof model !== 'string' || model.length > 264
        || /^(?:default|auto)$|^soul[-_]gateway\//i.test(model)
        || !(agent === 'pi' ? /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9._+/@-]*$/u.test(model)
            : /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\[1m\])?$/u.test(model))
        || typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0') || Buffer.byteLength(prompt, 'utf8') > 32768
        || !Number.isSafeInteger(deadline) || deadline <= now || deadline > now + 20000) {
        throw fail('INVALID_INPUT', 'Invalid security opinion request');
    }
    return input;
}

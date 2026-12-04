import { CODING_AGENT_NAMES } from './coding-agents.mjs';

export function availabilityFailure(value) {
    if (value?.source !== 'ala' || !CODING_AGENT_NAMES.includes(value.agent)
        || !['authentication', 'credits', 'rate-limit'].includes(value.category)) return null;
    return { source: 'ala', agent: value.agent, category: value.category };
}

export const FAILOVER_INSTRUCTION = 'The previous robot stopped because its coding-agent account could not continue. '
    + 'Continue the same task in this folder. Inspect the existing files and completed work first; do not repeat completed external actions. '
    + 'You have a new native session and must verify the current state before continuing.';

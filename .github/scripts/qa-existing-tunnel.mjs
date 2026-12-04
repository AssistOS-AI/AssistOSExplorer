import { isDeepStrictEqual } from 'node:util';

// The bootstrap workflow may create a missing tunnel. A dispatch that names one requires an exact existing publication.
export function requireSelectedTunnel(tunnels, env = process.env) {
    const expected = env.EXPECTED_EXISTING_TUNNEL_ID;
    if (!expected) return;
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(expected)
        || expected === env.CLOUDFLARE_PROTECTED_SHARED_TUNNEL_ID) {
        throw new Error('Invalid expected dedicated Explorer QA tunnel ID');
    }
    if (!Array.isArray(tunnels) || tunnels.length !== 1 || tunnels[0]?.id !== expected
        || tunnels[0].name !== env.CLOUDFLARE_TUNNEL_NAME || tunnels[0].deleted_at != null
        || tunnels[0].account_tag !== env.CLOUDFLARE_ACCOUNT_ID) {
        throw new Error('Expected one existing Explorer QA tunnel in the selected account');
    }
}

export function existingPublicationDnsId(detail, ingress, records, env = process.env) {
    requireSelectedTunnel([detail], env);
    const exactIngress = [
        { hostname: env.PUBLIC_HOST, service: 'http://127.0.0.1:8080' },
        { service: 'http_status:404' },
    ];
    if (!isDeepStrictEqual(ingress, exactIngress)) throw new Error('Existing Explorer QA ingress must match exactly');
    const dns = records?.[0];
    if (!Array.isArray(records) || records.length !== 1 || dns?.type !== 'CNAME'
        || dns.name !== env.PUBLIC_HOST || dns.content !== `${env.EXPECTED_EXISTING_TUNNEL_ID}.cfargotunnel.com`
        || dns.proxied !== true || dns.ttl !== 1 || typeof dns.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(dns.id)) {
        throw new Error('Expected one existing proxied Explorer QA CNAME with its record ID');
    }
    return dns.id;
}

export function sessionAge(timestamp, now = Date.now()) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
    const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
    if (seconds < 60) return 'just now';
    const [count, unit] = seconds < 3600 ? [Math.round(seconds / 60), 'minute']
        : seconds < 86400 ? [Math.round(seconds / 3600), 'hour']
            : [Math.round(seconds / 86400), 'day'];
    return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

export function sessionTitle(entry) {
    const title = String(entry.title || '').trim();
    if (title && title !== entry.id && title !== 'Untitled conversation' && title !== 'new session') return title;
    const timestamp = entry.createdAt || entry.startedAt || entry.updatedAt;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return 'New session';
    const date = new Date(timestamp);
    return `${new Intl.DateTimeFormat('ro-RO', { day: 'numeric', month: 'long' }).format(date)} ${new Intl.DateTimeFormat('ro-RO', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)}`;
}

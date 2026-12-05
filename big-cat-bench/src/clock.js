// The current local date and time as text for the model. The zone is the
// machine's, or TZ from .env (e.g. TZ=America/New_York).

/** e.g. "Saturday, December 5, 2026 at 2:32 PM (America/New_York)" */
export function nowText(date = new Date()) {
  const when = date.toLocaleString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
  return `${when} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
}

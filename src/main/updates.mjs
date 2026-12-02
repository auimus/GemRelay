const repository = 'auimus/GemRelay';
const releaseApi = 'https://api.github.com/repos/' + repository + '/releases';
export const releasePage = 'https://github.com/' + repository + '/releases';
const semver = /^v?(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

function parseVersion(raw) {
  if (typeof raw !== 'string' || raw.length > 96) return null;
  const match = semver.exec(raw);
  return match && { parts: match.slice(1, 4).map(Number), preview: Boolean(match[4]) };
}

function errorStatus(response) {
  if (response.status === 429 || (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) return 'rate_limited';
  return [401, 403, 404].includes(response.status) ? 'unreachable_repo' : 'error';
}

export function createReleaseUpdates({ version, request = fetch }) {
  const installed = parseVersion(version);
  let pending, tag;
  async function checkLatest() {
    tag = undefined;
    if (!installed) return { status: 'invalid_version' };
    const options = { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' } };
    let response;
    try {
      response = await request(releaseApi + '/latest', options);
      if (response.status === 404) {
        await response.body?.cancel();
        const list = await request(releaseApi + '?per_page=1', options);
        const status = list.ok ? 'unpublished' : errorStatus(list);
        await list.body?.cancel();
        return { status };
      }
    } catch {
      return { status: 'network_error' };
    }
    if (!response.ok) {
      const status = errorStatus(response);
      await response.body?.cancel().catch(() => {});
      return { status };
    }
    const data = await response.json().catch(() => null);
    if (data?.draft === true || data?.prerelease === true) return { status: 'unpublished' };
    const remote = parseVersion(data?.tag_name);
    if (!remote || remote.preview || data.draft !== false || data.prerelease !== false) return { status: 'invalid_release' };
    const at = remote.parts.findIndex((part, index) => part !== installed.parts[index]);
    const comparison = at < 0 ? Number(installed.preview) : remote.parts[at] - installed.parts[at];
    if (comparison > 0) tag = data.tag_name;
    return { status: comparison > 0 ? 'available' : comparison < 0 ? 'ahead' : 'current', version: remote.parts.join('.') };
  }
  return {
    check: () => pending ??= checkLatest().finally(() => { pending = undefined; }),
    downloadPage: () => tag ? releasePage + '/tag/' + encodeURIComponent(tag) : releasePage,
  };
}

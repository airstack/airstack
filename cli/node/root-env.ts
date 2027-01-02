/**
 * root-env.ts (node) — the environment for system tools that root starts.
 *
 * Ubuntu's cron gives PATH=/usr/bin:/bin. runuser and other admin tools are in /usr/sbin, so a lookup
 * with cron's PATH fails. C locale: the output is read by code.
 */
export const ROOT_ENV = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' }

/**
 * @type {import('next').NextConfig}
 *
 * NEXT_DIST_DIR exists so a build can be verified without disturbing the
 * .next/ directory that the running production server (PM2 `leo-outreach`)
 * is serving from.
 *
 * Why this matters: `next dev` and `next build` both write to distDir and
 * clear stale artifacts first. Running either against the default .next/ while
 * production is live deletes the BUILD_ID the running server needs, and the
 * site goes down until the next build finishes. Pointing a throwaway build at
 * a separate directory keeps production untouched:
 *
 *   NEXT_DIST_DIR=.next-verify npm run build     # safe, touches nothing live
 *
 * Defaults to ".next" when unset, so the normal build, `next dev` and the
 * PM2 start script are all unchanged.
 */
const nextConfig = {
  reactStrictMode: true,
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
};

export default nextConfig;

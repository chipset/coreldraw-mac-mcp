import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defaultHelper } from './bridge.mjs';

const execute = promisify(execFile);

// This read-only helper subcommand uses Core Graphics directly. It never activates
// the drawing, runs a Corel script or repeats an export after a verification error.
export async function verifySpotPDF(result, name) {
  const inconclusive = note => ({ ...result, status: 'failed', spotColor: { name, found: null, note } });
  let report;
  try {
    const { stdout } = await execute(process.env.CORELDRAW_HELPER || defaultHelper,
      ['verify-spot', result.path, name], { timeout: 30000, maxBuffer: 1024 * 1024 });
    report = JSON.parse(stdout);
  } catch (error) {
    if (error.killed) return inconclusive('PDF inspection timed out. Inspect the saved PDF before production.');
    try { report = JSON.parse(error.stdout); } catch { return inconclusive('PDF inspection unavailable. Rebuild the CorelDRAW helper.'); }
  }
  if (!report?.ok || report.name !== name || !Array.isArray(report.pages) || !report.pages.length) {
    if (report?.error && !/invalid run arguments/i.test(report.error)) return inconclusive(report.error);
    return inconclusive('PDF inspection requires an updated bridge. Rebuild the CorelDRAW helper.');
  }
  for (const [index, page] of report.pages.entries()) {
    if (page?.page !== index + 1) return inconclusive('PDF page verification is incomplete.');
    if (page.stroke === false) {
      throw new Error(`The PDF was written to ${result.path} but page ${page.page} has no painted ${name} spot outline. Check layer printability and mark the cut lines before exporting to a new path.`);
    }
    if (page.stroke !== true || !page.alias || !Number.isFinite(page.tint) || page.tint <= 0 || page.tint > 1) {
      return inconclusive(`PDF page ${page.page} is inconclusive. ${page.reason || 'Unable to verify the named spot stroke.'}`);
    }
  }
  return { ...result, spotColor: { name, found: true, pages: report.pages } };
}

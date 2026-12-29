import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
const cwd = process.cwd(),
  bin = dirname(process.execPath);
const escape = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
for (const [name, interval] of [
  ["poll", 75],
  ["insight", 600],
]) {
  const label = "org.example.relay." + name;
  const log = resolve(".state", name + ".log");
  writeFileSync(
    ".state/" + label + ".plist",
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(process.execPath)}</string><string>collector/${name}.mjs</string></array>
<key>WorkingDirectory</key><string>${escape(cwd)}</string>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>${escape(bin)}:/opt/homebrew/bin:${escape(homedir())}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
<key>HOME</key><string>${escape(homedir())}</string>
</dict>
<key>RunAtLoad</key><true/><key>StartInterval</key><integer>${interval}</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${escape(log)}</string>
<key>StandardErrorPath</key><string>${escape(log)}</string>
</dict></plist>\n`,
    { mode: 0o600 },
  );
}

#!/usr/bin/env node
/* ── 生成 iOS / iPadOS 描述文件（Web Clip）──────────────────────────────────
   产出：dist/ZCL-Whiteboard.mobileconfig

   这不是 provisioning profile（那个要用 Apple 开发者账号 + Mac 签名，只对原生
   .ipa 有意义）。这是 iOS 的「配置描述文件」，负载类型 com.apple.webClip.managed：
   装上去之后主屏长出一个独立的全屏图标，没有地址栏、没有 Safari 工具栏，并且享受
   iOS 对主屏应用的存储豁免（不会「7 天没打开就清掉本地数据」）。

   装法：Safari 打开这个文件 → 允许下载 → 设置 → 通用 → VPN 与设备管理 → 安装。
   别用微信 / QQ 内置浏览器打开，它们不认 application/x-apple-aspen-config。

   用法：
     node tools/ios-webclip.js
     node tools/ios-webclip.js --url=https://example.com/ --label=白板
   ──────────────────────────────────────────────────────────────────────── */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = path.resolve(__dirname, "..");
const ICON = path.join(ROOT, "src", "icon.png");
const OUT = path.join(ROOT, "dist", "ZCL-Whiteboard.mobileconfig");

const arg = (k, d) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith("--" + k + "="));
  return hit ? hit.slice(k.length + 3) : d;
};

const URL_ = arg("url", "https://zcl-whiteboard.pages.dev/");
const LABEL = arg("label", "白板");
const OUT_ = path.resolve(ROOT, arg("out", "dist/ZCL-Whiteboard.mobileconfig"));

if (!fs.existsSync(ICON)) {
  console.error("找不到图标：" + ICON);
  process.exit(1);
}
if (!/^https?:\/\//i.test(URL_)) {
  console.error("URL 必须是 http(s) 开头：" + URL_);
  process.exit(1);
}

const iconBuf = fs.readFileSync(ICON);
const iconB64 = iconBuf.toString("base64");
const uuid = () => crypto.randomUUID().toUpperCase();
const x = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>URL</key>
      <string>${x(URL_)}</string>
      <key>Label</key>
      <string>${x(LABEL)}</string>
      <key>Icon</key>
      <data>
${iconB64.replace(/(.{76})/g, "$1\n")}
      </data>
      <key>FullScreen</key>
      <true/>
      <key>IsRemovable</key>
      <true/>
      <key>PayloadIdentifier</key>
      <string>com.zcl.whiteboard.webclip.${uuid()}</string>
      <key>PayloadType</key>
      <string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key>
      <string>${uuid()}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
      <key>PayloadDisplayName</key>
      <string>${x(LABEL)}</string>
    </dict>
  </array>
  <key>PayloadDisplayName</key>
  <string>${x(LABEL)}</string>
  <key>PayloadDescription</key>
  <string>把 ZCL Whiteboard 装到主屏幕：全屏无地址栏，本地优先、可离线使用，联网可选。</string>
  <key>PayloadIdentifier</key>
  <string>com.zcl.whiteboard.profile.${uuid()}</string>
  <key>PayloadOrganization</key>
  <string>ZCL Whiteboard</string>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${uuid()}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
  <key>PayloadRemovalDisallowed</key>
  <false/>
</dict>
</plist>
`;

fs.mkdirSync(path.dirname(OUT_), { recursive: true });
fs.writeFileSync(OUT_, xml, "utf8");

const ok = Buffer.from(iconB64, "base64").equals(iconBuf)
  && (xml.match(/<dict>/g) || []).length === (xml.match(/<\/dict>/g) || []).length;
console.log("→ " + path.relative(ROOT, OUT_));
console.log("   url   " + URL_);
console.log("   icon  " + path.basename(ICON) + " " + iconBuf.length + "B" + (ok ? " ✔" : " ✘"));
if (!ok) process.exit(1);

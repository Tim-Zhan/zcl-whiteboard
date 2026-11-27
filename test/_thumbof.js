/* 缩略图探针（主进程）：把"资源管理器会显示的那张图"取出来。
   Windows 上 nativeImage.createThumbnailFromPath 走 IShellItemImageFactory，
   与缩略图缓存/照片缩略图处理器同一条链路 —— 这是"文件在资源管理器里有没有预览"的
   唯一可信判据（不要用"能不能用浏览器解码"来近似：浏览器不认 TIFF，
   而 TIFF 恰恰是我们要的容器）。

   用法：electron.exe verify/_thumbof.js <文件路径>
   输出：THUMB ok <宽>x<高>   或   THUMB none <原因> */
const { app, nativeImage } = require("electron");
const p = process.argv[2];

app.whenReady().then(async () => {
  let out;
  if (!p) out = "THUMB none 缺参数";
  else {
    try {
      const img = await nativeImage.createThumbnailFromPath(p, { width: 128, height: 128 });
      const s = img.isEmpty() ? null : img.getSize();
      out = s ? `THUMB ok ${s.width}x${s.height}` : "THUMB none empty";
    } catch (e) { out = "THUMB none " + ((e && e.message) || e); }
  }
  console.log(out);
  app.quit();
});

/* 生成一个最小但合法的单页 PDF（带一段文字和一个填充矩形），用于 PDF 导入回归 */
const fs = require("fs");
const path = require("path");

function makePdf(file) {
  const objs = [];
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  objs.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>");
  const stream = [
    "0.9 0.2 0.2 rg",
    "60 700 200 80 re f",
    "0 0 0 rg",
    "BT /F1 36 Tf 60 600 Td (PDF Import Test) Tj ET"
  ].join("\n");
  objs.push("<< /Length " + Buffer.byteLength(stream) + " >>\nstream\n" + stream + "\nendstream");
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += (i + 1) + " 0 obj\n" + body + "\nendobj\n";
  });
  const xrefPos = Buffer.byteLength(out);
  out += "xref\n0 " + (objs.length + 1) + "\n0000000000 65535 f \n";
  offsets.forEach(o => { out += String(o).padStart(10, "0") + " 00000 n \n"; });
  out += "trailer\n<< /Size " + (objs.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xrefPos + "\n%%EOF\n";
  fs.writeFileSync(file, out, "latin1");
  return file;
}
module.exports = { makePdf };
if (require.main === module) {
  const f = path.join(__dirname, "_pdf-sample.pdf");
  makePdf(f);
  console.log("wrote", f, fs.statSync(f).size, "bytes");
}

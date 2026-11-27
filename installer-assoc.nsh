; 1.4.65 —— 安装时的 .zclboard 关联补充
;
; electron-builder 的 fileAssociations 只写 ProgID / DefaultIcon / open 命令，
; **不会**写 PerceivedType，也**不会**挂缩略图处理器。
;
; ⚠ 1.4.65 实测结论（消融过，别凭直觉改）：
;   只写 `PerceivedType=image` **不足以**让资源管理器出预览图 ——
;   新建扩展名在全新的 explorer 里仍然显示 DefaultIcon（应用图标）。
;   必须在 **ProgID 上显式挂 ShellEx 的 IThumbnailProvider**：
;     {e357fccd-a995-4576-b01f-234630154e96} = IThumbnailProvider（接口）
;     {C7657C4A-9F68-40fa-A4DF-96BC08EB3551} = 系统 Photo 缩略图处理器（实现）
;   该处理器**按内容魔数选解码器，不看扩展名**（实测：PNG 内容存成 .jpg 也出缩略图）。
;   导出的 .zclboard 以一张完整 JPEG/PNG（画廊同款缩略图）开头、JSON 接在后面，
;   解码器读到 IEND/EOI 就停，尾部 JSON 被忽略 —— 正好出预览图。
;
; 注意：没有自研 IThumbnailProvider DLL（要单独编译 COM 并注册 CLSID，本项目不随包编译
; shell 扩展，见 NOTES-DETAIL 1.4.65 四、）。注册后若当前 explorer 已在跑，
; 它可能缓存了旧的类型解析结果 —— 重启 explorer.exe 即可立刻看到预览图。

!macro customInstall
  ; ① 扩展名 → ProgID，并声明"这是图片"
  WriteRegStr HKLM "Software\Classes\.zclboard" ""              "ZCLWhiteboard.Board"
  WriteRegStr HKLM "Software\Classes\.zclboard" "PerceivedType" "image"
  ; 1.4.67：Content Type 以前是 `image/jpeg` —— 任何按 MIME 判定的程序（微信就是这样）
  ; 都会把 .zclboard 当成图片，拖过去只发文件头那段缩略图、文件本体丢失。
  ; 缩略图靠的是 PerceivedType + 下面的 ShellEx，与 Content Type 无关，所以改成私有 MIME。
  WriteRegStr HKLM "Software\Classes\.zclboard" "Content Type"  "application/x-zclboard"

  ; ② ProgID 也声明图片
  WriteRegStr HKLM "Software\Classes\ZCLWhiteboard.Board" "PerceivedType" "image"

  ; ③ ★关键★ 给 ProgID 挂缩略图处理器（缺这一条就没有预览图）
  WriteRegStr HKLM "Software\Classes\ZCLWhiteboard.Board\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}" \
              "" "{C7657C4A-9F68-40fa-A4DF-96BC08EB3551}"
!macroend

!macro customUnInstall
  DeleteRegValue HKLM "Software\Classes\.zclboard" "PerceivedType"
  DeleteRegValue HKLM "Software\Classes\.zclboard" "Content Type"
  DeleteRegKey HKLM "Software\Classes\ZCLWhiteboard.Board\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}"
!macroend

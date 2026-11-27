# -*- coding: utf-8 -*-
"""1.4.133：问 Windows「这个点算标题栏还是客户区」。
   发 WM_NCHITTEST(0x0084)，返回值：1=HTCLIENT（能点） 2=HTCAPTION（点不到，被当拖动条）
   这条判据不依赖"窗口在最前面"，也不需要真实鼠标，所以能本地闭环 A/B。
   用法：python _hittest.py <pid> 937,28 1067,28 ..."""
import sys, json, ctypes
from ctypes import wintypes
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.windll.user32
k32 = ctypes.windll.kernel32
u.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
u.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
u.SendMessageW.argtypes = [wintypes.HWND, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
u.SendMessageW.restype = ctypes.c_ssize_t
u.GetClassNameW.argtypes = [wintypes.HWND, ctypes.c_wchar_p, ctypes.c_int]
u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]

pid = int(sys.argv[1])
pts = [tuple(float(v) for v in a.split(",")) for a in sys.argv[2:]]
WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def rect(h):
    r = wintypes.RECT(); u.GetWindowRect(h, ctypes.byref(r)); return [r.left, r.top, r.right - r.left, r.bottom - r.top]


mine = []


def cb(h, lp):
    p = wintypes.DWORD(); u.GetWindowThreadProcessId(h, ctypes.byref(p))
    if p.value == pid and u.IsWindowVisible(h):
        b = ctypes.create_unicode_buffer(64); u.GetClassNameW(h, b, 64)
        if b.value == "Chrome_WidgetWin_1":
            r = rect(h)
            if r[2] > 400 and r[3] > 300:
                mine.append((h, r))
    return True


u.EnumWindows(WNDENUMPROC(cb), 0)
if not mine:
    print(json.dumps({"ok": False, "err": "no window"})); sys.exit(2)
mine.sort(key=lambda m: -m[1][2] * m[1][3])
hwnd = mine[0][0]
wr = rect(hwnd)
org = wintypes.POINT(0, 0); u.ClientToScreen(wintypes.HWND(hwnd), ctypes.byref(org))

NAMES = {0: "HTNOWHERE", 1: "HTCLIENT", 2: "HTCAPTION", 3: "HTSYSMENU", 12: "HTTOP",
         13: "HTTOPLEFT", 14: "HTTOPRIGHT", 15: "HTBOTTOM", 16: "HTBOTTOMLEFT", 17: "HTBOTTOMRIGHT",
         10: "HTLEFT", 11: "HTRIGHT", 8: "HTMINBUTTON", 9: "HTMAXBUTTON", 20: "HTCLOSE"}

out = []
for (cx, cy) in pts:
    sx, sy = int(org.x + cx), int(org.y + cy)
    lp = ((sy & 0xFFFF) << 16) | (sx & 0xFFFF)
    r = u.SendMessageW(wintypes.HWND(hwnd), 0x0084, 0, lp)
    out.append({"css": [cx, cy], "screen": [sx, sy], "hit": int(r), "name": NAMES.get(int(r), str(int(r)))})

print(json.dumps({"ok": True, "hwnd": hwnd, "rect": wr, "client_origin": [org.x, org.y], "res": out},
                 ensure_ascii=False, indent=1))

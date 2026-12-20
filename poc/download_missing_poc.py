#!/usr/bin/env python3
"""POC: 用 AppleScript 驅動 Photos 匯出指定資產（觸發 iCloud 下載原圖）。

原理（2026-12-20 實測）：Photos 的 media item `id` = ZUUID(/L0/001 後綴亦可省略)，
export ... using originals true 會把 iCloud 原圖拉回本機圖庫並匯出真原圖。
本腳本以 `media item id "<UUID>"` 指定單張，匯出後以 DB 的 ZORIGINALFILESIZE
與圖庫內原圖逐位元核對（size + SHA-256）。

用法:
  python3 poc/download_missing_poc.py --uuid <ZUUID> [--out <dir>]
  python3 poc/download_missing_poc.py --smallest-missing jpeg|heic|raw|video
"""
import argparse, hashlib, sqlite3, subprocess, sys, time
from pathlib import Path

LIB = Path.home() / 'Pictures' / 'Photos Library.photoslibrary'

def sha256(p):
    h = hashlib.sha256()
    h.update(p.read_bytes())
    return h.hexdigest()

def find_asset(uuid=None, kind=None):
    conn = sqlite3.connect(f"file:{LIB/'database'/'Photos.sqlite'}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    base = """SELECT a.ZUUID,a.ZDIRECTORY,a.ZFILENAME,a.ZKIND,a.ZUNIFORMTYPEIDENTIFIER,
                     aa.ZORIGINALFILENAME,aa.ZORIGINALFILESIZE
              FROM ZASSET a LEFT JOIN ZADDITIONALASSETATTRIBUTES aa ON aa.ZASSET=a.Z_PK
              WHERE a.ZTRASHEDSTATE=0"""
    if uuid:
        r = conn.execute(base + " AND a.ZUUID=?", (uuid,)).fetchone()
        conn.close()
        return r
    utis = {'jpeg': ('public.jpeg', 'public.jpg'), 'heic': ('public.heic',),
            'raw': ('com.adobe.raw-image', 'com.sony.arw-raw-image'),
            'video': ('com.apple.quicktime-movie', 'public.mpeg-4')}[kind]
    best = None
    for r in conn.execute(base):
        if r['ZUNIFORMTYPEIDENTIFIER'] not in utis:
            continue
        if (LIB / 'originals' / r['ZDIRECTORY'] / r['ZFILENAME']).exists():
            continue
        if best is None or (r['ZORIGINALFILESIZE'] or 0) < (best['ZORIGINALFILESIZE'] or 0):
            best = r
    conn.close()
    return best

def main():
    ap = argparse.ArgumentParser(description='AppleScript 匯出缺圖 POC')
    ap.add_argument('--uuid')
    ap.add_argument('--smallest-missing', choices=['jpeg', 'heic', 'raw', 'video'])
    ap.add_argument('--out', default=str(Path(__file__).parent / 'download_test'))
    args = ap.parse_args()
    if not args.uuid and not args.smallest_missing:
        ap.error('--uuid 或 --smallest-missing 擇一')
    row = find_asset(uuid=args.uuid, kind=args.smallest_missing)
    if row is None:
        print('找不到符合的資產', file=sys.stderr); return 2
    out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
    print(f"資產: {row['ZUUID']} {row['ZORIGINALFILENAME']} ({row['ZUNIFORMTYPEIDENTIFIER']}, DB size={row['ZORIGINALFILESIZE']})")
    t0 = time.time()
    script = (f'tell application "Photos"\n'
              f'export {{media item id "{row["ZUUID"]}"}} to (POSIX file "{out}") using originals true\n'
              f'end tell')
    r = subprocess.run(['osascript', '-e', script], capture_output=True, text=True, timeout=600)
    dt = time.time() - t0
    if r.returncode != 0:
        print(f'AppleScript 失敗 ({dt:.1f}s): {r.stderr.strip()}', file=sys.stderr); return 1
    exp = out / row['ZORIGINALFILENAME']
    libp = LIB / 'originals' / row['ZDIRECTORY'] / row['ZFILENAME']
    print(f"匯出完成 ({dt:.1f}s): {exp} exists={exp.exists()}")
    if exp.exists():
        print(f"  匯出 size={exp.stat().st_size} (DB {row['ZORIGINALFILESIZE']}) match={exp.stat().st_size == row['ZORIGINALFILESIZE']}")
    if libp.exists() and exp.exists():
        print(f"  圖庫原圖 now exists=True, hash match={sha256(libp) == sha256(exp)}")
    return 0 if exp.exists() else 1

if __name__ == '__main__':
    sys.exit(main())

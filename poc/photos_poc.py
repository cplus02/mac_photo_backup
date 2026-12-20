#!/usr/bin/env python3
"""POC: 唯讀讀取 macOS Photos 圖庫（本機），盤點資產與原圖存在情況。

零相依（Python 標準庫），不修改圖庫：以 mode=ro 開啟 database/Photos.sqlite。
這是 Electron 正式版的探勘前身：正式版可用 Node 內建 node:sqlite 走同樣查詢。

用法:
  python3 poc/photos_poc.py [--library <path>] [--out <report.json>] [--check-exif 5]
"""
import argparse, json, os, sqlite3, struct, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

CORE_DATA_EPOCH = datetime(2001, 1, 1, tzinfo=timezone.utc)
ROWS = []

def cd_to_iso(ts):
    if ts is None:
        return None
    try:
        return (CORE_DATA_EPOCH + timedelta(seconds=float(ts))).astimezone().isoformat()
    except Exception:
        return None

def read_jpeg_exif(path):
    """最小 JPEG EXIF 解析（Make/Model/DateTimeOriginal），非 JPEG 回 None。"""
    try:
        with open(path, 'rb') as f:
            data = f.read(262144)
    except OSError:
        return None
    if not data.startswith(b'\xff\xd8'):
        return None
    i = 2
    exif = None
    while i + 4 <= len(data):
        if data[i] != 0xFF:
            break
        marker = data[i + 1]
        if marker in (0xD9, 0xDA):
            break
        seglen = struct.unpack('>H', data[i + 2:i + 4])[0]
        seg = data[i + 4:i + 2 + seglen]
        if marker == 0xE1 and seg.startswith(b'Exif\x00\x00'):
            exif = seg[6:]
            break
        i += 2 + seglen
    if not exif:
        return None
    out = {}
    try:
        endian = '<' if exif[:2] == b'II' else '>'
        def u16(o): return struct.unpack(endian + 'H', exif[o:o+2])[0]
        def u32(o): return struct.unpack(endian + 'I', exif[o:o+4])[0]
        def read_ifd(off, wanted):
            res = {}
            if off + 2 > len(exif):
                return res
            n = u16(off)
            for k in range(n):
                e = off + 2 + k * 12
                if e + 12 > len(exif):
                    break
                tag, typ, cnt = u16(e), u16(e + 2), u32(e + 4)
                if tag not in wanted:
                    continue
                if typ == 2:
                    voff = u32(e + 8) if cnt > 4 else e + 8
                    raw = exif[voff:voff + cnt]
                    res[tag] = raw.split(b'\x00')[0].decode('utf-8', 'replace').strip()
                elif tag == 0x8769:
                    res[tag] = u32(e + 8)
            return res
        ifd0 = read_ifd(u32(4), {0x010F, 0x0110, 0x8769})
        out['make'] = ifd0.get(0x010F)
        out['model'] = ifd0.get(0x0110)
        if 0x8769 in ifd0:
            ex = read_ifd(ifd0[0x8769], {0x9003, 0x9004})
            out['datetime_original'] = ex.get(0x9003) or ex.get(0x9004)
    except Exception:
        return out or None
    return out

def main():
    ap = argparse.ArgumentParser(description='Photos 圖庫唯讀 POC')
    ap.add_argument('--library', default=str(Path.home() / 'Pictures' / 'Photos Library.photoslibrary'))
    ap.add_argument('--out', default=str(Path(__file__).parent / 'output' / 'report.json'))
    ap.add_argument('--check-exif', type=int, default=5)
    args = ap.parse_args()

    lib = Path(args.library).expanduser()
    db = lib / 'database' / 'Photos.sqlite'
    originals = lib / 'originals'
    report = {'library': str(lib), 'db_exists': db.exists(), 'generated_at': datetime.now().astimezone().isoformat()}
    if not db.exists():
        print(f'找不到圖庫資料庫: {db}', file=sys.stderr)
        return 2
    uri = f'file:{db}?mode=ro'
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=10)
        conn.row_factory = sqlite3.Row
    except sqlite3.Error as e:
        print(f'唯讀開啟資料庫失敗（可能需要「全磁碟存取」授權給執行程式的 App/Terminal）: {e}', file=sys.stderr)
        return 3
    cur = conn.cursor()
    q = lambda sql, p=(): cur.execute(sql, p).fetchall()
    one = lambda sql, p=(): (cur.execute(sql, p).fetchone() or [None])[0]

    report['counts'] = {
        'assets_total': one('SELECT COUNT(*) FROM ZASSET'),
        'assets_not_trashed': one('SELECT COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0'),
        'favorites': one('SELECT COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZFAVORITE=1'),
        'screenshots_detected': one('SELECT COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZISDETECTEDSCREENSHOT=1'),
        'hidden': one('SELECT COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZHIDDEN=1'),
    }
    report['by_kind'] = {str(r[0]): r[1] for r in q('SELECT ZKIND, COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0 GROUP BY ZKIND')}
    report['by_kind_subtype'] = [list(r) for r in q('SELECT ZKIND, ZKINDSUBTYPE, COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0 GROUP BY ZKIND, ZKINDSUBTYPE ORDER BY 3 DESC LIMIT 12')]
    report['by_uti_top'] = [[r[0], r[1]] for r in q('SELECT ZUNIFORMTYPEIDENTIFIER, COUNT(*) FROM ZASSET WHERE ZTRASHEDSTATE=0 GROUP BY 1 ORDER BY 2 DESC LIMIT 12')]
    mn, mx = cur.execute('SELECT MIN(ZDATECREATED), MAX(ZDATECREATED) FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZDATECREATED IS NOT NULL').fetchone()
    report['date_range'] = {'from': cd_to_iso(mn), 'to': cd_to_iso(mx)}

    # 相機資訊藏在哪：全表搜尋含 CAMERA/MODEL 的欄位
    cam_cols = []
    for (tbl,) in q("SELECT name FROM sqlite_master WHERE type='table'"):
        cols = [r[1] for r in q(f'PRAGMA table_info("{tbl}")')]
        for c in cols:
            if any(k in c.upper() for k in ('CAMERA', 'MODEL', 'MAKE')):
                cam_cols.append(f'{tbl}.{c}')
    report['camera_related_columns'] = cam_cols[:40]
    try:
        report['additional_attributes'] = {
            'with_original_filename': one('SELECT COUNT(*) FROM ZADDITIONALASSETATTRIBUTES WHERE ZORIGINALFILENAME IS NOT NULL AND ZORIGINALFILENAME != ""'),
            'camera_capture_device_values_sample': [list(r) for r in q('SELECT ZCAMERACAPTUREDEVICE, COUNT(*) FROM ZADDITIONALASSETATTRIBUTES GROUP BY 1 ORDER BY 2 DESC LIMIT 8')],
        }
    except sqlite3.Error as e:
        report['additional_attributes'] = {'error': str(e)}

    # 相機資訊（資料庫 ZEXTENDEDATTRIBUTES，缺圖時也能分類）
    try:
        report['camera_from_db'] = {
            'with_model': one('SELECT COUNT(*) FROM ZASSET a JOIN ZEXTENDEDATTRIBUTES e ON e.Z_PK=a.ZEXTENDEDATTRIBUTES WHERE a.ZTRASHEDSTATE=0 AND e.ZCAMERAMODEL IS NOT NULL AND e.ZCAMERAMODEL != ""'),
            'lens_with_model': one('SELECT COUNT(*) FROM ZASSET a JOIN ZEXTENDEDATTRIBUTES e ON e.Z_PK=a.ZEXTENDEDATTRIBUTES WHERE a.ZTRASHEDSTATE=0 AND e.ZLENSMODEL IS NOT NULL AND e.ZLENSMODEL != ""'),
            'top_models': [[r[0], r[1]] for r in q("SELECT (e.ZCAMERAMAKE||' '||e.ZCAMERAMODEL), COUNT(*) FROM ZASSET a JOIN ZEXTENDEDATTRIBUTES e ON e.Z_PK=a.ZEXTENDEDATTRIBUTES WHERE a.ZTRASHEDSTATE=0 AND e.ZCAMERAMODEL IS NOT NULL AND e.ZCAMERAMODEL != '' GROUP BY 1 ORDER BY 2 DESC LIMIT 10")],
        }
    except sqlite3.Error as e:
        report['camera_from_db'] = {'error': str(e)}

    # 原圖存在情況（全部未刪除資產逐一 stat，只讀）
    rows = q('''SELECT a.ZUUID, a.ZFILENAME, a.ZDIRECTORY, a.ZKIND, a.ZUNIFORMTYPEIDENTIFIER,
                      aa.ZORIGINALFILENAME, aa.ZORIGINALFILESIZE
               FROM ZASSET a LEFT JOIN ZADDITIONALASSETATTRIBUTES aa ON aa.ZASSET = a.Z_PK
               WHERE a.ZTRASHEDSTATE=0''')
    present = missing = 0
    present_by_kind = {}
    missing_by_kind = {}
    present_by_uti = {}
    missing_by_uti = {}
    size_sum = 0
    for r in rows:
        p = originals / (r['ZDIRECTORY'] or '') / r['ZFILENAME']
        kind = str(r['ZKIND'])
        uti = r['ZUNIFORMTYPEIDENTIFIER'] or 'unknown'
        if p.exists():
            present += 1
            present_by_kind[kind] = present_by_kind.get(kind, 0) + 1
            present_by_uti[uti] = present_by_uti.get(uti, 0) + 1
            if r['ZORIGINALFILESIZE']:
                size_sum += int(r['ZORIGINALFILESIZE'])
        else:
            missing += 1
            missing_by_kind[kind] = missing_by_kind.get(kind, 0) + 1
            missing_by_uti[uti] = missing_by_uti.get(uti, 0) + 1
    report['originals'] = {
        'present_on_disk': present, 'missing_on_disk': missing,
        'present_by_kind': present_by_kind, 'missing_by_kind': missing_by_kind,
        'present_by_uti': present_by_uti, 'missing_by_uti': missing_by_uti,
        'videos_present': present_by_kind.get('1', 0),
        'present_size_bytes_sum_from_db': size_sum,
        'note': 'missing = iCloud 優化儲存、原圖未下載到本機（或已驅逐）；路徑 = originals/<ZDIRECTORY>/<ZFILENAME>',
    }

    # 樣本：最新 8 + 最舊 4，附原檔名與本機路徑
    def sample(order, limit):
        out = []
        for r in q(f'''SELECT a.ZUUID, a.ZFILENAME, a.ZDIRECTORY, a.ZDATECREATED, a.ZWIDTH, a.ZHEIGHT,
                              a.ZKIND, a.ZUNIFORMTYPEIDENTIFIER, aa.ZORIGINALFILENAME, aa.ZORIGINALFILESIZE
                       FROM ZASSET a LEFT JOIN ZADDITIONALASSETATTRIBUTES aa ON aa.ZASSET = a.Z_PK
                       WHERE a.ZTRASHEDSTATE=0 AND a.ZDATECREATED IS NOT NULL ORDER BY a.ZDATECREATED {order} LIMIT {int(limit)}'''):
            p = originals / (r['ZDIRECTORY'] or '') / r['ZFILENAME']
            out.append({
                'uuid': r['ZUUID'], 'internal_filename': r['ZFILENAME'],
                'original_filename': r['ZORIGINALFILENAME'], 'date_created': cd_to_iso(r['ZDATECREATED']),
                'size_px': f"{r['ZWIDTH']}x{r['ZHEIGHT']}", 'kind': r['ZKIND'], 'uti': r['ZUNIFORMTYPEIDENTIFIER'],
                'file_size_bytes': r['ZORIGINALFILESIZE'], 'original_present': p.exists(),
                'original_path': str(p),
            })
        return out
    report['samples_latest'] = sample('DESC', 8)
    report['samples_oldest'] = sample('ASC', 4)

    # JPEG EXIF 實測（機型/拍攝時間能否從原圖直接讀）
    exif_checked = []
    for r in q('''SELECT a.ZFILENAME, a.ZDIRECTORY FROM ZASSET a WHERE ZTRASHEDSTATE=0
                  AND ZUNIFORMTYPEIDENTIFIER IN ('public.jpeg','public.jpg') ORDER BY ZDATECREATED DESC LIMIT 200'''):
        p = originals / (r['ZDIRECTORY'] or '') / r['ZFILENAME']
        if not p.exists():
            continue
        ex = read_jpeg_exif(p)
        exif_checked.append({'file': r['ZFILENAME'], 'exif': ex})
        if len(exif_checked) >= args.check_exif:
            break
    report['jpeg_exif_samples'] = exif_checked
    conn.close()

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2))

    print(f"圖庫: {lib}")
    print(f"資產總數: {report['counts']['assets_total']}（未刪除 {report['counts']['assets_not_trashed']}）")
    print(f"種類 ZKIND 分布: {report['by_kind']}")
    print(f"日期範圍: {report['date_range']['from']} ～ {report['date_range']['to']}")
    print(f"原圖在本機: {present}，不在本機(未下載/已驅逐): {missing}")
    print(f"本機原圖總大小（DB 欄位合計）: {size_sum/1e9:.1f} GB")
    print(f"JPEG EXIF 樣本: {json.dumps(exif_checked, ensure_ascii=False)}")
    print(f"報告已寫入: {out_path}")
    return 0

if __name__ == '__main__':
    sys.exit(main())

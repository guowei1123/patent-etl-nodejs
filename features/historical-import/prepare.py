"""Build a disk-backed Excel/Parquet/PDF join. No writes to source files."""
import argparse
from contextlib import ExitStack, closing
import datetime
import hashlib
import importlib.util
import json
import os
import re
import sqlite3
import sys
from time import monotonic
from itertools import islice, zip_longest
from threading import Event, Thread
from pathlib import Path
from zipfile import ZipFile

import duckdb
import fastexcel
import openpyxl
import pyarrow as pa

MODULE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("pdf_extract", MODULE / "pdf/extract-patent-pdf.py")
pdf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pdf)

# The native reader materializes a worksheet and its Arrow output in memory.
FAST_EXCEL_XML_LIMIT = 256 * 1024 * 1024

def publication(value):
    text = re.sub(r"\s+", "", str(value or "")).upper()
    if re.fullmatch(r"\d{7,12}[ABCUY]\d?", text):
        text = "CN" + text
    if not re.fullmatch(r"CN\d{7,12}[ABCUY]\d?", text):
        raise ValueError("公开号必须包含 A/B/C/U/Y 种类码")
    return text


def application(value):
    if not isinstance(value, str):
        raise ValueError("申请号必须为文本，防止 Excel 数值精度丢失")
    result = re.sub(r"[\s.]", "", value.upper())
    result = re.sub(r"^(CN|ZL)", "", result)
    if re.fullmatch(r"(?:\d{8}|\d{12})[\dX]", result):
        result = result[:-1]
    elif not re.fullmatch(r"(?:\d{8}|\d{12})", result):
        raise ValueError("申请号格式无效")
    return "CN" + result


def date(value):
    if isinstance(value, (datetime.date, datetime.datetime)):
        return value.strftime("%Y-%m-%d")
    text = str(value or "").strip().replace("年", "-").replace("月", "-").replace("日", "")
    text = text.replace("/", "-").replace(".", "-")
    if re.fullmatch(r"\d{8}", text):
        text = f"{text[:4]}-{text[4:6]}-{text[6:]}"
    try:
        parts = text.split(" ")[0].split("-")
        return datetime.date(*map(int, parts)).isoformat()
    except (ValueError, TypeError):
        raise ValueError("公开／公告日期无效")


COUNTRIES = {'中国': 'CN', '美国': 'US', '日本': 'JP', '韩国': 'KR', '德国': 'DE',
             '法国': 'FR', '英国': 'GB', '欧洲专利局': 'EP', '瑞士': 'CH', '加拿大': 'CA',
             '中国台湾': 'TW', '中国香港': 'HK', '国际局': 'WO'}


def country_code(value):
    value = value.strip().upper()
    return COUNTRIES.get(value, value if re.fullmatch('[A-Z]{2}', value) else '')


def extra_metadata(field):
    def text(key):
        v = field(key)
        return '' if v is None else str(v).strip()

    def items(key, sep=r'[;；\n]+'):
        return [s.strip() for s in re.split(sep, text(key)) if s.strip()]

    def dated(value, label):
        try:
            return date(value)
        except ValueError:
            raise ValueError(label + '无效')

    def compact(**values):
        return {k: v for k, v in values.items() if v is not None and v != '' and v != []}

    # 申请国家与申请人国籍、公开国别各自独立。
    prefix = re.match(r'^([A-Z]{2})\s*\d', text('application').upper())
    typ = text('appType')
    code = {'实用新型': '20', '实用新型专利': '20', '发明': '10', '发明专利': '10',
            '发明申请': '10', '发明授权': '10', '发明公开': '10'}.get(typ, typ)
    main = compact(app_date=dated(field('appDate'), '申请日') if text('appDate') else '',
                   app_type=code, app_country=country_code(text('appCountry')) if text('appCountry')
                   else (prefix[1] if prefix else ''))
    for key, col in [('claimCount', 'claim_count'), ('independentCount', 'independent_claim_count')]:
        if re.fullmatch(r'\d{1,8}(?:\.0+)?', text(key)):
            main[col] = int(float(text(key)))

    # 多项优先权以组合列逐条解析，单独的日期列可能只有最早日期。
    numbers, dates, countries = items('priorityNumber'), items('priorityDate'), items('priorityCountry')
    combined = items('priorityInfo')
    priorities = []
    for i in range(max(len(numbers), len(combined), len(dates))):
        value = combined[i] if i < len(combined) else ''
        match = re.fullmatch(r'(.+?)\s+(\d{8}|\d{4}[-/]\d{1,2}[-/]\d{1,2})', value)
        number = match[1] if match else (numbers[i] if i < len(numbers) else value)
        day = match[2] if match else (dates[i] if i < len(dates) and len(dates) == max(len(numbers),len(combined),len(dates)) else '')
        prefix = re.match(r'^([A-Za-z]{2})\s*(?=\d)', number)
        country = prefix[1].upper() if prefix else (country_code(countries[i]) if i < len(countries) else '')
        priorities.append(compact(country=country, doc_number=number[prefix.end():] if prefix else number,
                                  date=dated(day, '优先权日') if day else '', sequence=str(i+1)))
    if priorities:
        main['priority_info'] = {'priorities': priorities}

    def parties(key):
        names = items(key)
        def aligned(values, index):
            return values[index] if len(values) == len(names) else ''
        addresses = items(key+'Address')
        result = []
        for i, name in enumerate(names):
            address = aligned(addresses, i)
            postal = re.match(r'^(\d{6})\b', address)
            row = compact(name=name, address=address, postcode=postal[1] if postal else '')
            if key == 'applicant':
                row.update(compact(country=country_code(aligned(items('applicantCountry', r'[,，;；\n]+'), i)),
                    province=text('applicantProvince').split(';')[0].strip() if len(names)==1 else '',
                    city=aligned(items('applicantCity'), i).strip('[]'),
                    county=aligned(items('applicantCounty'), i).strip('[]')))
            result.append(row)
        return result

    agencies, agents = items('agency'), items('agent')
    if len(agencies) == 1 and agents:
        agencies *= len(agents)
    if agencies and agents and len(agencies) != len(agents):
        agents = [''] * len(agencies) + agents
    citations = []
    for value in items('citation', r'[;；,，\n]+'):
        m = re.fullmatch(r'([A-Z]{2})([A-Z0-9./-]*?\d)([A-Z]\d?)?', re.sub(r'\s+', '', value.upper()))
        if m:
            citations.append(compact(country=m[1], doc_number=m[2], kind=m[3]))
    return compact(patent=main or None, applicant=parties('applicant'),
                   agent=[compact(agency=a, agent=b) for a,b in zip_longest(agencies, agents)],
                   examiner=[{'name': n} for n in items('examiner')],
                   assignee=parties('assignee'), citation=citations)


def files(source, extension):
    path = Path(source)
    result = sorted(path.rglob(f"*{extension}")) if path.is_dir() else [path]
    result = [p for p in result if p.is_file() and p.name.lower().endswith(extension) and not p.name.startswith("~$")]
    if not result:
        raise ValueError(f"来源中未找到 {extension} 文件")
    return result


class ExcelSourceError(ValueError):
    """An Excel source problem that can be shown in the import workspace."""


class ParquetSourceError(ValueError):
    """A Parquet source problem that can be shown in the import workspace."""


def read_excel_header(book, path, sheet_name):
    try:
        sheet = book[sheet_name] if sheet_name else book.worksheets[0]
    except (KeyError, IndexError):
        raise ExcelSourceError(f'Excel 文件“{path.name}”中找不到工作表“{sheet_name or "首个工作表"}”') from None
    # Some exporters declare A1:A1 even when the sheet contains many rows and columns.
    sheet.reset_dimensions()
    rows = sheet.iter_rows(values_only=True)
    headers = [str(value or "").strip() for value in next(rows, ())]
    return sheet, headers, rows


def read_excel_data(path, sheet_name, headers, fallback_rows):
    """Use native Excel parsing without coercing mixed identifier/date columns."""
    with ZipFile(path) as workbook:
        xml_size = sum(
            entry.file_size for entry in workbook.infolist()
            if entry.filename.startswith("xl/") and entry.filename.endswith(".xml")
        )
    if xml_size > FAST_EXCEL_XML_LIMIT:
        return fallback_rows
    try:
        reader = fastexcel.read_excel(str(path))
        # Calamine may trim leading blank cells and generate names for empty headers.
        # Compare the physical header values before trusting the data positions.
        first = reader.load_sheet(
            sheet_name, header_row=None, skip_rows=0, n_rows=1, dtypes="string", eager=True
        )
        fast_headers = [str(column[0].as_py() or "").strip() for column in first.columns] if first.num_rows else []
        if fast_headers != headers:
            return fallback_rows
        data, cell_errors = reader.load_sheet(
            sheet_name, schema_sample_rows=None, dtype_coercion="strict"
        ).to_arrow_with_errors()
        if cell_errors or data.num_columns != len(headers):
            return fallback_rows
    except (fastexcel.FastExcelError, ValueError, OverflowError):
        return fallback_rows
    return arrow_rows(data)


def arrow_rows(data):
    for offset in range(0, data.num_rows, 4096):
        columns = []
        for column in data.slice(offset, 4096).columns:
            values = column.to_pylist()
            # Calamine represents integral Excel numbers as Float64. Match the
            # existing raw metadata encoding for ordinary integer cells.
            columns.append([
                int(value) if isinstance(value, float) and value.is_integer() else value
                for value in values
            ])
        yield from zip(*columns)


def excel_column_mapping(configured, headers, source):
    def normalize(label):
        return re.sub(r"\s+", "", label.replace("（", "(").replace("）", ")"))

    exact = set(headers)
    if len(exact) != len(headers):
        raise ExcelSourceError(f"{source}包含重复列名，请修正表头")
    normalized = {}
    for header in headers:
        normalized.setdefault(normalize(header), []).append(header)

    mapping = {}
    for field, label in configured.items():
        if not label:
            continue
        if label in exact:
            mapping[field] = label
            continue
        matches = normalized.get(normalize(label), [])
        if len(matches) > 1:
            raise ExcelSourceError(f'{source}有多个列与“{label}”匹配，请填写准确列名')
        if matches:
            mapping[field] = matches[0]
    if "publication" not in mapping:
        raise ExcelSourceError(f'{source}缺少公开号映射列“{configured["publication"]}”，请检查表头与列名映射')
    return mapping


def inspect(config):
    result = {}
    if config.get('stage') == 'images':
        samples = []
        for origin, name in pdf.pdf_names(Path(config['pdfPath']), 9999):
            samples.append({'file': origin, 'columns': [name]})
            if len(samples) >= 10:
                break
        result['pdfPath'] = {'fileCount': len(samples), 'samples': samples}
        return result
    for key in ("excelPath", "descriptionPath", "claimsPath"):
        stage = config.get('stage', 'all')
        if not config.get(key) or (stage == 'metadata' and key != 'excelPath') or stage == 'images' or (stage == 'text' and key == 'excelPath'):
            continue
        shared = stage == 'text' and config.get('descriptionPath') == config.get('claimsPath')
        if shared and key == 'claimsPath':
            continue
        paths = files(config[key], ".xlsx" if key == "excelPath" else ".parquet")
        columns = []
        for path in paths[:10]:
            if key == "excelPath":
                book = openpyxl.load_workbook(path, read_only=True, data_only=True)
                try:
                    _, headers, _ = read_excel_header(book, path, config.get("sheet"))
                    columns.append({"file": str(path), "columns": headers, "sheets": book.sheetnames})
                finally:
                    book.close()
            else:
                connection = duckdb.connect()
                try:
                    columns.append({"file": str(path), "columns": [r[0] for r in connection.execute("DESCRIBE SELECT * FROM read_parquet(?)", [str(path)]).fetchall()]})
                finally:
                    connection.close()
        result['textPath' if shared else key] = {"fileCount": len(paths), "samples": columns}
    return result


def text_sources(config):
    sources = {}
    for section in ('description', 'claims'):
        source = config.get(section + 'Path')
        if source:
            group = (source, config[section + 'Key'])
            sources.setdefault(group, {})[section] = config[section + 'Text']
    return sources


def sql_identifier(name):
    return '"' + name.replace('"', '""') + '"'


def text_source_files(config):
    for (source, key), sections in text_sources(config).items():
        for file in files(source, '.parquet'):
            yield file, key, sections


def resolve_text_columns(engine, file, key, sections):
    headers = {
        row[0] for row in engine.execute(
            "DESCRIBE SELECT * FROM read_parquet(?)", [str(file)]
        ).fetchall()
    }
    if key not in headers:
        raise ParquetSourceError(f'Parquet 文件“{file.name}”缺少公开号列“{key}”，请核对列名映射')
    resolved = {}
    for section, name in sections.items():
        if section == 'claims' and name not in headers:
            aliases = {'权利要求': '权利要求书', '权利要求书': '权利要求'}
            name = aliases.get(name) if aliases.get(name) in headers else name
        if name not in headers:
            raise ParquetSourceError(f'Parquet 文件“{file.name}”缺少正文列“{name}”，请核对列名映射')
        resolved[section] = sql_identifier(name)
    return sql_identifier(key), resolved


def progress(message, **details):
    print(json.dumps({"message": message, **details}, ensure_ascii=False), flush=True)


class ExcelScanStopped(Exception):
    pass


def excel_snapshot(paths, config):
    sources = []
    for path in paths:
        info = path.stat()
        sources.append([str(path), info.st_size, info.st_mtime_ns])
    return json.dumps({"version": 1, "config": config, "sources": sources}, sort_keys=True)


def prepare(config, output, parent_exited=None):
    with ExitStack() as resources:
        connection = resources.enter_context(closing(sqlite3.connect(output / "index.sqlite", timeout=30)))
        prepare_records(config, output, parent_exited, connection, resources)


def prepare_records(config, output, parent_exited, connection, resources):
    stage = config.get('stage', 'all')
    before_date = config.get('beforeDate')
    excel_paths = files(config["excelPath"], ".xlsx") if stage in ("metadata", "all") else []
    checkpoint = output / "metadata-scan.checkpoint"
    resumable = parent_exited is not None and stage == "metadata"
    snapshot = excel_snapshot(excel_paths, config) if resumable else None
    connection.execute("PRAGMA cache_size=-65536")
    if resumable:
        # Serialize SQLite writers if an old preparation child is still closing.
        connection.execute("PRAGMA locking_mode=EXCLUSIVE")
        connection.execute("BEGIN EXCLUSIVE")
    if resumable and checkpoint.is_file():
        saved_snapshot, file_start, saved_row, row_count = connection.execute(
            "SELECT snapshot, file_index, row_number, row_count FROM excel_scan"
        ).fetchone()
        if saved_snapshot != snapshot:
            raise ExcelSourceError("Excel 来源文件已变化，请按新来源创建导入任务")
        connection.execute("DELETE FROM chosen")
        connection.execute("DELETE FROM body")
        connection.commit()
        progress(f"继续检查基础信息，已保存 {row_count} 行", scannedRows=row_count)
    else:
        connection.executescript("""BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS metadata; DROP TABLE IF EXISTS chosen; DROP TABLE IF EXISTS body;
          DROP TABLE IF EXISTS excel_scan; DROP TABLE IF EXISTS excel_scan_errors;
          CREATE TABLE metadata(pub TEXT PRIMARY KEY, app TEXT, data TEXT, conflict INTEGER DEFAULT 0);
          CREATE INDEX metadata_app ON metadata(app);
          CREATE TABLE chosen(pub TEXT PRIMARY KEY, data TEXT);
          CREATE TABLE body(pub TEXT, section TEXT, content TEXT, conflict INTEGER DEFAULT 0, PRIMARY KEY(pub,section));
          CREATE TABLE excel_scan(snapshot TEXT, file_index INTEGER, row_number INTEGER, row_count INTEGER);
          CREATE TABLE excel_scan_errors(data TEXT);""")
        row_count, file_start, saved_row = 0, 0, 1
        if resumable:
            connection.execute("INSERT INTO excel_scan VALUES (?, 0, 1, 0)", (snapshot,))
        connection.commit()
        if resumable:
            checkpoint.touch()

    def save_scan(file_index, row_number):
        if resumable:
            connection.execute("UPDATE excel_scan SET file_index=?, row_number=?, row_count=?",
                               (file_index, row_number, row_count))
        connection.commit()

    def stopping():
        return resumable and ((output / "cancel.json").exists() or parent_exited.is_set())

    def stop_scan(file_index, row_number):
        save_scan(file_index, row_number)
        progress(f"已保存基础信息检查进度，共 {row_count} 行", scannedRows=row_count)
        raise ExcelScanStopped()

    errors = None if resumable else resources.enter_context(
        (output / "source-errors.jsonl").open("w", encoding="utf-8")
    )
    if stage in ('text', 'images'):
        with (output / 'database-records.jsonl').open(encoding='utf-8') as snapshot:
            for line in snapshot:
                record = json.loads(line)
                record['application'] = application(record['application']) if record.get('application') else ''
                connection.execute('INSERT OR IGNORE INTO metadata(pub,app,data) VALUES (?,?,?)',
                                   (record['publication'], record['application'], json.dumps(record, ensure_ascii=False)))
    for file_index in range(file_start, len(excel_paths)):
        path = excel_paths[file_index]
        last_row = saved_row if file_index == file_start else 1
        if stopping():
            stop_scan(file_index, last_row)
        book = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            sheet, headers, rows = read_excel_header(book, path, config.get("sheet"))
            source = f'Excel 文件“{path.name}”的工作表“{sheet.title}”'
            columns = excel_column_mapping(config["columns"], headers, source)
            rows = read_excel_data(path, sheet.title, headers, rows)
            for row_number, row in islice(enumerate(rows, 2), last_row - 1, None):
                if resumable and row_number % 100 == 0 and stopping():
                    stop_scan(file_index, row_number - 1)
                if not any(v is not None for v in row):
                    continue
                row_count += 1
                raw = dict(zip_longest(headers, row[:len(headers)]))
                def field(key):
                    return raw.get(columns.get(key))
                try:
                    pub = publication(field("publication"))
                    app = application(field("application")) if field("application") else ''
                    kind = re.search(r"[ABCUY]\d?$", pub)[0]
                    record = {"publication": pub, "application": app, "kind": kind, "date": date(field("date")) if field('date') else '',
                              "grant": publication(field("grant")) if field("grant") else "",
                              "grantDate": date(field("grantDate")) if field("grantDate") else "",
                              "raw": {k: str(v) if isinstance(v, (datetime.date, datetime.datetime)) else v for k, v in raw.items()},
                              "source": f"{path}::{sheet.title}::row={row_number}"}
                    for key in ("title", "abstract", "applicant", "inventor", "ipc"):
                        record[key] = str(field(key) or "").strip()
                    record['extra'] = extra_metadata(field)
                    old = connection.execute("SELECT data FROM metadata WHERE pub=?", (pub,)).fetchone()
                    if old:
                        previous = json.loads(old[0])
                        if any(previous.get(k) != record.get(k) for k in ("application", "kind", "date", "grant", "title", "extra")):
                            connection.execute("UPDATE metadata SET conflict=1 WHERE pub=?", (pub,))
                    else:
                        connection.execute("INSERT INTO metadata(pub,app,data) VALUES (?,?,?)", (pub, app, json.dumps(record, ensure_ascii=False)))
                except ValueError as error:
                    error_line = json.dumps({"source": str(path), "row": row_number, "error": str(error)}, ensure_ascii=False)
                    if resumable:
                        connection.execute("INSERT INTO excel_scan_errors VALUES (?)", (error_line,))
                    else:
                        errors.write(error_line + "\n")
                if row_count % 1000 == 0:
                    save_scan(file_index, row_number)
                    progress(f"已检查基础信息 {row_count} 行", scannedRows=row_count)
        finally:
            book.close()
        save_scan(file_index + 1, 1)
    connection.commit()
    if resumable:
        if excel_snapshot(files(config['excelPath'], '.xlsx'), config) != snapshot:
            raise ExcelSourceError("Excel 来源文件已变化，请按新来源创建导入任务")
        if stopping():
            stop_scan(len(excel_paths), 1)
        with (output / "source-errors.jsonl").open("w", encoding="utf-8") as report:
            for (line,) in connection.execute("SELECT data FROM excel_scan_errors ORDER BY rowid"):
                report.write(line + "\n")
    progress("正在按完整公开号关联本阶段数据", scannedRows=row_count)
    selected = 0
    # Every publication can already hold another stage's data. Fill all supplied versions;
    # only transactional grant cleanup may remove A after all grant content is complete.
    for pub, data, conflict in connection.execute("SELECT pub,data,conflict FROM metadata ORDER BY CASE WHEN substr(json_extract(data,'$.kind'),1,1) IN ('B','C') THEN 0 ELSE 1 END,pub"):
        if selected % 1000 == 0 and stopping():
            # Excel is already indexed. Discard only the partially assembled candidates.
            raise ExcelScanStopped()
        record = json.loads(data)
        reasons = []
        if conflict:
            reasons.append("同一公开号的基础信息冲突，请核对来源")
        if record['kind'][0] in 'BC':
            record["date"] = record["grantDate"] or record["date"]
        if record.get('date'):
            try:
                record['date'] = date(record['date'])
            except ValueError:
                reasons.append('已有公告日期无效，请补入正确基础信息')
        if before_date and record["date"] and record["date"] >= before_date:
            continue
        if config["limit"] and selected >= config["limit"]:
            break
        record.update({"status": "blocked" if reasons else "ready", "reasons": reasons, "description": "", "claims": "",
                       "metadataPending": not all(record.get(key) for key in ('application', 'date', 'title'))})
        connection.execute("INSERT INTO chosen VALUES (?,?)", (record["publication"], json.dumps(record, ensure_ascii=False)))
        selected += 1
    connection.commit()
    progress(f"已选择 {selected} 件本阶段候选专利")
    engine = None
    if stage in ('text', 'all') and any(config.get(key) for key in ('descriptionPath', 'claimsPath')):
        engine = duckdb.connect(str(output / "join.duckdb"))
        selected_numbers = [pub for (pub,) in connection.execute("SELECT pub FROM chosen")]
        engine.register("selected_input", pa.table({"pub": pa.array(selected_numbers, type=pa.string())}))
        engine.execute("CREATE OR REPLACE TABLE selected AS SELECT pub FROM selected_input")
        engine.unregister("selected_input")
    body_files = list(text_source_files(config)) if engine is not None else []
    body_rows = 0
    last_body_update = monotonic()
    for index, (path, key, sections) in enumerate(body_files):
        def report_body(completed):
            progress(
                f"正在读取正文，已处理 {completed}/{len(body_files)} 个 Parquet 读取项",
                preparationProgress=dict(phase='body', completed=completed, total=len(body_files), rows=body_rows),
            )
        key, resolved = resolve_text_columns(engine, path, key, sections)
        columns = ", ".join(f"CAST({name} AS VARCHAR)" for name in resolved.values())
        if index == 0:
            report_body(0)
        # Projection and filtering happen in DuckDB; only selected versions return to Python.
        query = f"""SELECT p.* FROM
                    (SELECT upper(regexp_replace(CAST({key} AS VARCHAR), '\\s', '', 'g')) AS publication_key,
                    {columns} FROM read_parquet(?)) p
                    JOIN selected s ON s.pub=CASE WHEN starts_with(p.publication_key, 'CN')
                      THEN p.publication_key ELSE 'CN' || p.publication_key END"""
        cursor = engine.execute(query, [str(path)])
        while batch_rows := cursor.fetchmany(100):
            body_rows += len(batch_rows)
            for number, *contents in batch_rows:
                pub = publication(number)
                for section, content in zip(sections, contents):
                    content = (content or "").strip()
                    old = connection.execute("SELECT content FROM body WHERE pub=? AND section=?", (pub, section)).fetchone()
                    if old and old[0] != content:
                        connection.execute("UPDATE body SET conflict=1 WHERE pub=? AND section=?", (pub, section))
                    elif not old:
                        connection.execute("INSERT INTO body(pub,section,content) VALUES (?,?,?)", (pub, section, content))
            if monotonic() - last_body_update >= 1.5:
                report_body(index)
                last_body_update = monotonic()
        connection.commit()
        report_body(index + 1)
    if engine is not None:
        engine.close()
    if stage == 'images' and config.get('_streamImages'):
        from image_stream import write_plan
        write_plan(connection, output, config)
        progress(f"已确定 {selected} 件候选，准备按压缩包顺序提取附图", candidateTotal=selected)
        return
    if stage in ('images', 'all'):
        progress("正在解压目标版本 PDF 并提取附图")
    reader = pdf.TextReader(config["ocr"]) if stage in ('images', 'all') else None
    pdf_args = argparse.Namespace(
        output=str(output / "images"), batch="HISTORY", dpi=300, pages=None,
        max_pages=500, before_year=9999, save_pdf=False, figures=True,
        include_body_figures=False,
    )
    targets = {row[0] for row in connection.execute('SELECT pub FROM chosen')}
    # Archives are source containers; labelled PDF dates can supply announcement batches.
    entries = pdf.prepared_pdf_entries(Path(config['pdfPath']), 9999, 100 * 1024**2, output / 'unpacked', targets) if stage in ('images', 'all') else []
    for origin, name, content in entries:
        number = pdf.patent_number(Path(name).name)
        if not number:
            continue
        chosen = connection.execute("SELECT data FROM chosen WHERE pub=?", (number,)).fetchone()
        if not chosen:
            continue
        record = json.loads(chosen[0])
        if record["status"] == "blocked" or number in config["noDrawingNumbers"]:
            continue
        try:
            pdf_args.publication_date = record.get("date") or None
            result = pdf.extract(content, name, origin, pdf_args, reader)
            if result["status"] == "extracted":
                pdf_date = result.get('publication_date')
                if pdf_date:
                    if record.get('date') and record['date'] != pdf_date:
                        record['reasons'].append('PDF 公告日期与基础信息不一致，请核对')
                    elif not record.get('date'):
                        record['date'] = pdf_date
                    if before_date and pdf_date >= before_date:
                        record['reasons'].append('PDF 公告日期超出原预览范围，请重新生成预览')
                record['metadataPending'] = not all(record.get(key) for key in ('application','date','title'))
                manifest = str(Path(result["directory"]) / "manifest.json")
                if record.get("pdfManifest") and record["pdfManifest"] != manifest:
                    record["reasons"].append("同一公开号存在不同 PDF，请核对版本")
                else:
                    record["pdfManifest"] = manifest
            else:
                record["reasons"].append("PDF 未识别附图，请核对页码或确认无附图")
        except Exception:
            record["reasons"].append("PDF 解析失败，请检查文件及 OCR 依赖")
        connection.execute("UPDATE chosen SET data=? WHERE pub=?", (json.dumps(record, ensure_ascii=False), number))
        connection.commit()
        progress(f"已检查 PDF：{number}")
    total = ready = blocked = 0
    with (output / "records.jsonl").open("w", encoding="utf-8") as destination:
        for pub, data in connection.execute("SELECT pub,data FROM chosen ORDER BY pub"):
            if total % 1000 == 0 and stopping():
                raise ExcelScanStopped()
            record = json.loads(data)
            for section in ("description", "claims"):
                if stage not in ('text', 'all') or not config.get(section + 'Path'):
                    continue
                body = connection.execute("SELECT content,conflict FROM body WHERE pub=? AND section=?", (pub, section)).fetchone()
                if not body or not body[0]:
                    record["reasons"].append(f"缺少对应版本的{'说明书' if section == 'description' else '权利要求'}")
                elif body[1]:
                    record["reasons"].append(f"{section} 存在冲突的重复正文")
                else:
                    record[section] = body[0]
            if stage in ('images', 'all') and not record.get("pdfManifest") and pub not in config["noDrawingNumbers"]:
                record["reasons"].append("缺少附图 PDF 或未识别附图")
            record["status"] = "blocked" if record["reasons"] else "ready"
            total += 1
            ready += record["status"] == "ready"
            blocked += record["status"] == "blocked"
            destination.write(json.dumps(record, ensure_ascii=False) + "\n")
    progress(f"已完成文件关联：候选 {total}，可导入 {ready}，待补齐 {blocked}", candidateTotal=total)


def requested_numbers(config, output):
    """Disk-backed distinct source keys; database lookup never scans the entire patent table."""
    if config['stage'] == 'images' and config.get('_streamImages'):
        from image_stream import scan
        count = scan(config, output, progress)
        progress(f"已扫描 {count} 个完整公开号", requestedTotal=count)
        return
    engine = duckdb.connect(str(output / 'requested.duckdb'))
    engine.execute('CREATE OR REPLACE TABLE requested(pub VARCHAR PRIMARY KEY)')
    if config['stage'] == 'text':
        source_files = list(text_source_files(config))
        for index, (file, key, sections) in enumerate(source_files):
            progress(
                f"正在提取公开号，已处理 {index}/{len(source_files)} 个 Parquet 读取项",
                preparationProgress=dict(phase='source', completed=index, total=len(source_files)),
            )
            key, _ = resolve_text_columns(engine, file, key, sections)
            engine.execute(f'''INSERT OR IGNORE INTO requested SELECT DISTINCT
              CASE WHEN starts_with(number,'CN') THEN number ELSE 'CN' || number END
              FROM (SELECT upper(regexp_replace(CAST({key} AS VARCHAR),'\\s','','g')) number FROM read_parquet(?))
              WHERE regexp_full_match(number,'(CN)?[0-9]{{7,12}}[ABCUY][0-9]?')''', [str(file)])
    else:
        for _, name in pdf.pdf_names(Path(config['pdfPath']), 9999):
            number = pdf.patent_number(Path(name).name)
            if number:
                engine.execute('INSERT OR IGNORE INTO requested VALUES (?)', [number])
        for number in config.get('noDrawingNumbers', []):
            engine.execute('INSERT OR IGNORE INTO requested VALUES (?)', [number])
    cursor = engine.execute('SELECT pub FROM requested ORDER BY pub')
    total = 0
    with (output / 'requested.jsonl').open('w', encoding='utf-8') as target:
        while rows := cursor.fetchmany(500):
            total += len(rows)
            for (number,) in rows:
                target.write(json.dumps(number) + '\n')
    engine.close()
    if config['stage'] == 'text':
        progress(f"已提取 {total} 个完整公开号", requestedTotal=total)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--inspect", action="store_true")
    parser.add_argument('--keys', action='store_true')
    parser.add_argument('--image-plan', action='store_true')
    parser.add_argument('--checkpoint-excel', action='store_true')
    args = parser.parse_args()
    config = json.load(sys.stdin) if args.config == "-" else json.loads(Path(args.config).read_text(encoding="utf-8"))
    if args.image_plan and config.get('stage') == 'images':
        config['_streamImages'] = True
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    if args.keys:
        requested_numbers(config, output)
    elif args.inspect:
        print(json.dumps(inspect(config), ensure_ascii=False))
    else:
        parent_exited = None
        if args.checkpoint_excel:
            parent_exited = Event()

            def watch_parent():
                os.read(sys.stdin.fileno(), 1)
                parent_exited.set()

            Thread(target=watch_parent, daemon=True).start()
        prepare(config, output, parent_exited)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        main()
    except ExcelScanStopped:
        sys.exit(2)
    except (ExcelSourceError, ParquetSourceError) as error:
        print(json.dumps({"sourceError": str(error)}, ensure_ascii=False), flush=True)
        sys.exit(1)
    except Exception as error:
        print(json.dumps({
            "errorType": type(error).__name__,
            "errorCode": getattr(error, "sqlite_errorname", None) or getattr(error, "errno", None),
        }), flush=True)
        sys.exit(1)

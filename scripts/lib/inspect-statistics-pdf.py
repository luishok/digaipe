"""Inspect and render actual application PDF exports. No report data is synthesized here."""
import json
import sys
from pathlib import Path
import fitz

source = Path(sys.argv[1])
document = fitz.open(source)
assert len(document) > 0
text = '\n'.join(page.get_text() for page in document)
assert len(text.strip()) > 20, 'The PDF has no readable text'
outside = []
for number, page in enumerate(document):
    for block in page.get_text('dict')['blocks']:
        for line in block.get('lines', []):
            for span in line.get('spans', []):
                x0, y0, x1, y1 = span['bbox']
                if x0 < -1 or y0 < -1 or x1 > page.rect.width + 1 or y1 > page.rect.height + 1:
                    outside.append({'page': number + 1, 'text': span['text']})
assert not outside, f'Text outside the page: {outside[:4]}'
document[0].get_pixmap(matrix=fitz.Matrix(1.5, 1.5)).save(source.with_suffix('.png'))
if len(document) > 1:
    document[-1].get_pixmap(matrix=fitz.Matrix(1.5, 1.5)).save(source.with_name(source.stem + '-last.png'))
print(json.dumps({'pages': len(document), 'text': text}, ensure_ascii=True))

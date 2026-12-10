#!/usr/bin/env python3
"""生成 PDF 打印卡内嵌中文字体子集（WenQuanYi Zen Hei → GB2312 + ASCII + 常用标点）。
用法: /opt/python-3.12/bin/python3 scripts/make-font.py
输出: server/assets/fonts/cjk-sans.ttf （pdf-lib 在生成打印卡时按需二次子集化嵌入）"""
from fontTools import subset

SRC = "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"
OUT = "server/assets/fonts/cjk-sans.ttf"

# GB2312 全字符集（6763 汉字 + 符号）+ ASCII + 常用标点/符号
chars = set(chr(c) for c in range(0x20, 0x7F))
for hi in range(0xA1, 0xF8):
    for lo in range(0xA1, 0xFF):
        try:
            chars.add(bytes([hi, lo]).decode("gb2312"))
        except UnicodeDecodeError:
            pass
chars.update("—…「」『』《》〈〉℃±≤≥×÷√①②③④⑤⑥⑦⑧⑨⑩㎜‐–―−•·")

opts = subset.Options()
opts.name_IDs = ["*"]
opts.notdef_outline = True
opts.recalc_bounds = True
opts.drop_tables += ["FFTM"]
from fontTools.ttLib import TTFont
font = TTFont(SRC, fontNumber=0)
sub = subset.Subsetter(opts)
sub.populate(text="".join(chars))
sub.subset(font)
font.save(OUT)
print("glyphs:", font["maxp"].numGlyphs, "->", OUT)

"""把英文合成模型放進網頁版。先執行 ../translator/export_english_voice.py 與 export_english_encoder.py。"""
import pathlib, shutil
WEB = pathlib.Path(__file__).resolve().parents[1]
for file in (WEB.parent / "pocket-onnx-en").iterdir():      # 解碼器和中文版共用
    if file.name != "decoder.onnx":
        shutil.copyfile(file, WEB / "models" / ("en." + file.name))

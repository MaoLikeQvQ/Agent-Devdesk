"""Offline privacy worker. Pipe protocol: JSON string in, UTF-16 ranges out."""
import json
import re
import sys

import spacy


def load(language):
    model = spacy.load(
        language + "_core_web_sm",
        exclude=["tok2vec", "tagger", "parser", "attribute_ruler", "lemmatizer", "senter"],
    )
    if model.meta["version"] != "3.8.0" or model.lang != language or model.pipe_names != ["ner"]:
        raise RuntimeError("Unexpected privacy model")
    return model


# The English tokenizer can include adjacent Chinese prose in a name. Keep
# original offsets while separating scripts and independent record lines.
HAN = r"\u3400-\u9fff\uf900-\ufaff\U00020000-\U000323af"
RUNS = {
    "zh": re.compile(r"[^A-Za-z\r\n]+"),
    "en": re.compile(fr"[^{HAN}，。；！？、：\r\n]+"),
}
LETTERS = {"zh": re.compile(fr"[{HAN}]"), "en": re.compile("[A-Za-z]")}
KINDS = {"PERSON": "PERSON", "ORG": "ORG", "GPE": "ADDRESS", "LOC": "ADDRESS", "FAC": "ADDRESS"}


def detect(text, models):
    offsets = [0]
    for char in text:
        offsets.append(offsets[-1] + (2 if ord(char) > 0xffff else 1))

    hits = []
    for lang, model in models.items():
        runs = ((m.group(), m.start()) for m in RUNS[lang].finditer(text)
                if LETTERS[lang].search(m.group()))
        for doc, base in model.pipe(runs, as_tuples=True, batch_size=16):
            for entity in doc.ents:
                kind = KINDS.get(entity.label_)
                if kind and LETTERS[lang].search(entity.text):
                    hits.append([offsets[base + entity.start_char], offsets[base + entity.end_char], kind, lang])
    return hits


def main():
    if spacy.__version__ != "3.8.2":
        raise RuntimeError("Unexpected spaCy version")
    models = {lang: load(lang) for lang in ("zh", "en")}
    for line in sys.stdin.buffer:
        result = detect(json.loads(line), models)
        del line
        print(json.dumps(result, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    main()

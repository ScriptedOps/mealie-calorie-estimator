#!/usr/bin/env python3
"""Convert a FSANZ nutrient profiles workbook or UTF-8 CSV to app JSON."""

import argparse
import csv
import json
import math
import re
from pathlib import Path


def normalized(text):
    return " ".join(re.findall(r"[a-z0-9]+", text.lower()))


def column(headers, names, unit=None, require_unit=False):
    labels = [normalized(str(header or "")) for header in headers]
    for name in names:
        label = normalized(name)
        if unit:
            expected = sorted(f"{label} {unit.lower()}".split())
            for index, header in enumerate(labels):
                basis_removed = re.sub(r" (?:per )?100 ?g$", "", header)
                if sorted(basis_removed.split()) == expected:
                    return index
        if not require_unit and label in labels:
            return labels.index(label)
    return None


def number(value):
    try:
        amount = float(value)
        return amount if math.isfinite(amount) and amount >= 0 else None
    except (TypeError, ValueError):
        return None


FIELDS = {
    "proteinPer100g": (("Protein", "Protein, total"), "g"),
    "carbsPer100g": (("Available carbohydrate, with sugar alcohols", "Available carbohydrates, with sugar alcohols",
                      "Available carbohydrate", "Available carbohydrates"), "g"),
    "fatPer100g": (("Fat, total", "Total fat", "Fat"), "g"),
    "saturatedFatPer100g": (("Total saturated fat", "Total saturated fatty acids", "Total saturated fatty acids, sum of individual fatty acids", "Saturated fat",
                             "Saturated fatty acids", "Fatty acids, total saturated"), "g"),
    "fiberPer100g": (("Dietary fibre", "Total dietary fibre"), "g"),
    "sugarPer100g": (("Total sugars", "Sugars, total", "Sugars"), "g"),
    "sodiumPer100g": (("Sodium", "Sodium (Na)"), "mg"),
    "cholesterolPer100g": (("Cholesterol",), "mg"),
}
ENERGY = ("Energy, with dietary fibre", "Energy including dietary fibre", "Energy")
TRANS = ("Total trans fat", "Total trans fatty acids", "Trans fat", "Trans fatty acids", "Fatty acids, total trans")
MONO = ("Total monounsaturated fat", "Total monounsaturated fatty acids", "Monounsaturated fatty acids",
        "Fatty acids, total monounsaturated")
POLY = ("Total polyunsaturated fat", "Total polyunsaturated fatty acids", "Polyunsaturated fatty acids",
        "Fatty acids, total polyunsaturated")


class WorksheetFormatError(ValueError):
    pass


def import_profiles(rows):
    for headers in rows:
        food_id = column(headers, ("Public Food Key", "Food Key", "Food ID", "Food code", "AUSNUT food code", "Food 8 digit code"))
        food_name = column(headers, ("Food name", "Food description", "Food name (short)"))
        energy = column(headers, ENERGY, "kJ")
        if food_id is not None and food_name is not None and energy is not None:
            break
    else:
        raise WorksheetFormatError("No food key, food name and energy (kJ) header found")

    fields = {key: column(headers, *definition) for key, definition in FIELDS.items()}
    # Require units for trans fat because these workbooks may report it in either mg or g.
    trans_g = column(headers, TRANS, "g", require_unit=True)
    trans_mg = column(headers, TRANS, "mg", require_unit=True)
    mono = column(headers, MONO, "g")
    poly = column(headers, POLY, "g")
    records = []
    for row in rows:
        def cell(index):
            return str(row[index]).strip() if index is not None and index < len(row) and row[index] is not None else ""

        key, name, kj = cell(food_id), cell(food_name), number(cell(energy))
        if not key or not name or kj is None:
            continue
        nutrients = {field: number(cell(index)) for field, index in fields.items()}
        trans = number(cell(trans_g))
        mg = number(cell(trans_mg))
        m, p = number(cell(mono)), number(cell(poly))
        nutrients.update(
            kcalPer100g=kj / 4.184,
            transFatPer100g=trans if trans is not None else mg / 1000 if mg is not None else None,
            unsaturatedFatPer100g=m + p if m is not None and p is not None else None,
        )
        records.append(dict(id=key, name=name, nutrients=nutrients))

    if not records:
        raise WorksheetFormatError("The worksheet contained no food rows with valid energy")
    return records


def read_profiles(path):
    if path.suffix.lower() == ".csv":
        with path.open(encoding="utf-8-sig", newline="") as source:
            return import_profiles(csv.reader(source))

    if path.suffix.lower() != ".xlsx":
        raise ValueError("Expected a .xlsx workbook or UTF-8 .csv worksheet")
    try:
        from openpyxl import load_workbook
    except ImportError as exc:
        raise ValueError("For .xlsx support install openpyxl, or export the nutrient profiles sheet as CSV") from exc

    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        for sheet in workbook.worksheets:
            try:
                return import_profiles(sheet.values)
            except WorksheetFormatError:
                continue
    finally:
        workbook.close()
    raise WorksheetFormatError("Could not find a nutrient profiles worksheet with food keys, names and energy")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("worksheet", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        records = read_profiles(args.worksheet)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    args.output.write_text(json.dumps(records, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Imported {len(records)} food records into {args.output}")


if __name__ == "__main__":
    main()

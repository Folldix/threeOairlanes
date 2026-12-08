"""pvpython post-processing script (runs INSIDE the ParaView container, no network).

Usage: pvpython postprocess.py <config.json>

Outputs (under cfg["out_dir"]):
  slices/<field>_<axis>.bin + .json   little-endian Float32 raster, JSON header (see worker pipeline docs)
  surface/model_raw.npz               points(float32 Nx3), tris(uint32 Mx3), cp(float32 N)  -> worker wraps it into GLB
  vtk/internal.vtu, vtk/model.vtp     VTK exports (model.vtp carries the Cp point array)

NOTE: written against the ParaView 5.11 python API; not exercised in CI (needs the ParaView image).
"""
import json
import os
import sys

import numpy as np
from paraview import servermanager as sm
from paraview.simple import (Calculator, MergeBlocks, ExtractSurface, OpenFOAMReader, ResampleToImage,
                             SaveData, Triangulate, UpdatePipeline)
from vtk.numpy_interface import dataset_adapter as dsa
from vtk.util.numpy_support import vtk_to_numpy

cfg = json.load(open(sys.argv[1]))
case_dir, out_dir, mag_u = cfg["case_dir"], cfg["out_dir"], float(cfg["mag_u"])
q = 0.5 * mag_u * mag_u  # kinematic dynamic pressure (rhoInf = 1)
for sub in ("slices", "surface", "vtk"):
    os.makedirs(os.path.join(out_dir, sub), exist_ok=True)

reader = OpenFOAMReader(FileName=os.path.join(case_dir, "case.foam"))
reader.MeshRegions = ["internalMesh"]
reader.CellArrays = ["U", "p"]
reader.UpdatePipelineInformation()
times = list(reader.TimestepValues) if hasattr(reader.TimestepValues, "__iter__") else [reader.TimestepValues]
t_last = times[-1] if times else 0.0
UpdatePipeline(time=t_last, proxy=reader)

UNITS = {"Umag": "m/s", "Cp": "1"}


def write_slice(field, axis, arr, spec):
    rows, cols = spec["shape"]
    data = np.ascontiguousarray(arr.reshape(rows, cols), dtype="<f4")
    base = os.path.join(out_dir, "slices", "%s_%s" % (field, axis))
    data.tofile(base + ".bin")
    header = {
        "format": "aerotunnel.slice/1", "field": field, "units": UNITS[field], "axis": axis,
        "position": spec["position"], "plane_axes": spec["plane_axes"], "shape": [rows, cols],
        "bounds": spec["bounds"], "dtype": "float32", "endianness": "little", "layout": "row-major (v rows, u fastest)",
        "components": 1, "nan_means": "no data (inside the body / outside the mesh)", "time": t_last,
        "byte_length": int(data.nbytes), "data_file": os.path.basename(base) + ".bin",
    }
    json.dump(header, open(base + ".json", "w"), indent=2)


merged = MergeBlocks(Input=reader)
for spec in cfg["slices"]:
    ax = spec["axis"]
    rs = ResampleToImage(Input=merged)
    rs.UseInputBounds = 0
    rs.SamplingBounds = spec["sampling_bounds"]  # [x0,x1,y0,y1,z0,z1], one pair collapsed
    rs.SamplingDimensions = spec["sampling_dims"]
    UpdatePipeline(time=t_last, proxy=rs)
    ds = dsa.WrapDataObject(sm.Fetch(rs))
    U = np.asarray(ds.PointData["U"], dtype=np.float64)
    p = np.asarray(ds.PointData["p"], dtype=np.float64)
    valid = np.asarray(ds.PointData["vtkValidPointMask"]).astype(bool)
    umag = np.linalg.norm(U, axis=1)
    cp = p / q if q > 0 else p * 0
    for name, arr in (("Umag", umag), ("Cp", cp)):
        a = arr.astype(np.float32)
        a[~valid] = np.nan
        write_slice(name, ax, a, spec)

# ---- model surface with Cp
surf_reader = OpenFOAMReader(FileName=os.path.join(case_dir, "case.foam"))
avail = [str(r) for r in surf_reader.GetProperty("MeshRegions").Available]
regions = [r for r in avail if "model" in r and "internalMesh" not in r]
surf_reader.MeshRegions = regions
surf_reader.CellArrays = ["U", "p"]
surf_reader.UpdatePipelineInformation()
UpdatePipeline(time=t_last, proxy=surf_reader)
surf = Triangulate(Input=ExtractSurface(Input=MergeBlocks(Input=surf_reader)))
calc = Calculator(Input=surf)
calc.AttributeType = "Point Data"
calc.ResultArrayName = "Cp"
calc.Function = "p/%r" % q
UpdatePipeline(time=t_last, proxy=calc)
poly = sm.Fetch(calc)
pts = vtk_to_numpy(poly.GetPoints().GetData()).astype(np.float32)
tris = vtk_to_numpy(poly.GetPolys().GetConnectivityArray()).astype(np.uint32).reshape(-1, 3)
cp = vtk_to_numpy(poly.GetPointData().GetArray("Cp")).astype(np.float32)
np.savez(os.path.join(out_dir, "surface", "model_raw.npz"), points=pts, tris=tris, cp=cp)

# ---- VTK exports
SaveData(os.path.join(out_dir, "vtk", "internal.vtu"), proxy=merged)
SaveData(os.path.join(out_dir, "vtk", "model.vtp"), proxy=calc)
print("pvpython: done, t=%s" % t_last)

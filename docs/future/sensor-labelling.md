# Future: identifying the Dell "Other" temperature sensors

**Status:** deferred. Until done, these sensors are hidden as "Unidentified".

## Background

The Host is a Dell OptiPlex 3000. The `dell_ddv` hwmon driver reports labels straight from the BIOS:

| sysfs | Label | Notes |
|---|---|---|
| temp1 | CPU | |
| temp2 | Ambient | reads high (~64–66 °C) — worth verifying too |
| temp3, temp9 | Video | always 0 — no discrete GPU; hide |
| temp4 | Memory | |
| temp5, temp6, temp7, temp8, temp10 | Other | **unidentified** |

(`dell_smm` exposes the same ten values without labels.) The BIOS itself does not name them, so the only route is empirical correlation.

## Procedure

Record all sensors (plus CPU package, NVMe Composite, fan RPM) every 2 s throughout. Let temperatures settle between phases.

1. **Idle baseline** — 10 min idle.
2. **CPU** — `stress-ng --cpu 8 --timeout 5m`. Sensors tracking CPU package → likely VRM / CPU-adjacent.
3. **Memory** — `stress-ng --vm 4 --vm-bytes 75% --timeout 5m`. Confirms the "Memory" sensor; any "Other" following it → DIMM area.
4. **Disk** — `fio --name=r --rw=read --bs=1M --size=8G --direct=1 --filename=/path/on/nvme` (or large `dd`). Sensors tracking NVMe Composite → SSD area.
5. **Network** — sustained `iperf3` or large download. Rising sensor → NIC / chipset (PCH).
6. **Cool-down** — 10 min idle. Sensors that barely moved in any phase → board ambient / PSU area.

For each "Other" sensor, compare its delta and lag against each load phase; the strongest correlate suggests its location.

## Intended Sentinel feature

A "Sensor Labelling" section in Dashboard Settings that charts all sensors together, can trigger each load phase, and lets the Operator rename a sensor. Requires: stress-ng, fio, iperf3 on the Host; load phases must be Operator-initiated only (they are the one exception to Sentinel being observe-only, and would need an ADR amendment to ADR-0003).

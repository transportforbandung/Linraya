# Linraya service quality standard (guideline)

How TfB rates each transit service for Linraya, in the style of the ITDP BRT
Standard: every element has described levels, and every level has a fixed
number of points. A rater picks the level whose description fits, and writes
its points in `config/networks.json`.

- **This file** explains what each level means. It is the guideline for raters.
- **`config/quality.json`** is the machine copy. It lists each element's
  allowed points, the rating thresholds, the score-to-priority line and the
  trip deductions. Keep the two files in step: a build fails if a rating uses
  points that `quality.json` does not allow.
- **Scores are for processing only.** They set routing priority. They are
  never shown in the app (TfB decision, 13 Dec 2026).

Element IDs in the JSON files are English; the names in this guideline keep
their Indonesian labels for raters.

Status: the element structure was agreed with Naufal on 14 Dec 2026. Points
that Naufal did not set, the rating thresholds, the priority line, the trip
deductions and every service rating below are drafts (`"placeholder": true`
in `quality.json`).

## How to rate

1. Rate what a typical rider meets on a typical weekday, not the best vehicle
   or the best stop.
2. If a service sits between two levels, pick the lower one.
3. Rate the network once in `networks.<id>.quality`. Override single
   elements on a route (`routes.<id>.quality`) only where that route clearly
   differs. Mode defaults (`modeDefaults.<mode>.quality`) cover networks with
   no rating of their own.
4. Write the reason in the network's `reason` field when it is not obvious,
   so the rating can be checked later.

Example:

```json
"metro-jabar-trans": {
  "quality": { "dedicated-lane": 0, "boarding-point": 5, "level-boarding": 2, "air-conditioning": 8, "accessibility": 3,
               "closed-doors": 4, "operation": 9, "fare-clarity": 8, "payment-methods": 4, "route-information": 6, "leg-length": 0 }
}
```

`leg-length` is the one element rated with a distance instead of points:
the shortest ride, in km, that the service is preferred for. `0` means any
length; `10` means rides of 10 km or more:

```json
"minibus": { "quality": { "leg-length": 10 } }
```

## Matrix: elements, levels and points

Maximum: 96 points.

### 1. Jalur (lane)

| Element | Points | Level | Description |
|---|---|---|---|
| `dedicated-lane`: Jalur khusus | **20** | Terpisah penuh | Rail or an exclusive lane no other vehicle can enter. |
| | **10** | Sebagian | A dedicated or priority lane on most busy sections. |
| | **0** | Campur lalu lintas | Mixed traffic along the whole route. |

### 2. Naik dan turun (boarding)

| Element | Points | Level | Description |
|---|---|---|---|
| `boarding-point`: Tempat naik | **10** | Stasiun | Every boarding point is a station with a platform (train). |
| | **5** | Campuran | A mix of proper shelters and plain roadside points (e.g. MJT). |
| | **0** | Tidak tetap | No regular stops: boarding anywhere along the kerb or sidewalk, hail and ride (e.g. TMB, DAMRI, angkot). |
| `level-boarding`: Naik sejajar peron | **5** | Ya | Vehicle floor level with the platform at every stop. |
| | **2** | Sebagian | Level at some stops or with some vehicles. |
| | **0** | Tidak | Steps or a high step everywhere. |

### 3. Armada (vehicles)

| Element | Points | Level | Description |
|---|---|---|---|
| `air-conditioning`: Pendingin udara | **8** | Semua armada | All vehicles have working AC. |
| | **4** | Sebagian armada | Some vehicles have working AC. |
| | **0** | Tidak ada | No AC. |
| `accessibility`: Ramah difabel | **6** | Ya | Low floor or ramp on every vehicle, with wheelchair space. |
| | **3** | Sebagian | Only some vehicles or some stops. |
| | **0** | Tidak | Wheelchair users cannot board without being lifted. |
| `closed-doors`: Pintu tertutup saat berjalan | **4** | Ya | Doors are closed while moving. |
| | **0** | Tidak | Doors open, or passengers stand in the doorway. |

### 4. Operasi (operation: reliability and running speed)

| Element | Points | Level | Description |
|---|---|---|---|
| `operation`: Operasi | **15** | 1. Jadwal ditaati | Fixed timetable, almost always run to it. |
| | **12** | 2. Jadwal di titik tertentu | Fixed timetable, but only controlled at certain points such as termini. |
| | **9** | 3. Teratur tanpa jadwal | No timetable, but regular: runs as if timetabled, and passenger numbers do not change it. |
| | **4** | 4. Jadwal, melambat karena penumpang | There is a timetable, but passenger numbers affect speed and make it slower. |
| | **0** | 5. Tergantung penumpang | No timetable; passenger numbers are the main influence (e.g. waiting until full, ngetem). |

### 5. Pembayaran (payment)

| Element | Points | Level | Description |
|---|---|---|---|
| `fare-clarity`: Kejelasan tarif | **8** | Tetap dan terintegrasi | Fixed fare, with free or cheap transfers within the network. |
| | **5** | Tetap dan tertulis | Fixed fare or a published fare table. |
| | **0** | Tidak pasti | Distance-based with no official table, or negotiated. |
| `payment-methods`: Cara bayar | **4** | Tunai dan nontunai | Both cash and cashless (card, QR) accepted. Counts even if cash is accepted only for some riders, e.g. elderly passengers. |
| | **2** | Nontunai saja | Cashless only. |
| | **0** | Tunai saja | Cash only. |

### 6. Informasi (information)

| Element | Points | Level | Description |
|---|---|---|---|
| `route-information`: Informasi rute | **6** | Lengkap | Route information at stops and stop announcements on board. |
| | **4** | Di sebagian besar halte | Route information at most stops; nothing on board. |
| | **2** | Di beberapa halte | Route information at some stops only. |
| | **0** | Tidak ada | No route information. |

### 7. Jarak perjalanan (ride length): trial, added 14 Dec 2026

Rated with a distance, not with points: the shortest ride (km) the service is
preferred for. The router checks each ride on the service: a ride at least
that long earns the high points, a shorter ride the low points. Services
suited to any length are rated `0`.

| Element | Points | Level | Description |
|---|---|---|---|
| `leg-length`: Jarak perjalanan | **10** | Sesuai | The ride is at least the service's rated distance (always, when rated `0`). |
| | **0** | Terlalu pendek | The ride is shorter than the service is meant for (e.g. elf rated `10` for a 4 km hop). |

| Rating (km) | Meaning | Draft use |
|---|---|---|
| 0 | Preferred at any ride length | angkot, bus, shuttle, train |
| 5 | Preferred for rides of 5 km or more | |
| 10 | Preferred for rides of 10 km or more | elf |

## From points to results

| Result | Rule | Draft values |
|---|---|---|
| Score | points ÷ 96 × 100, rounded; with distance bands, per ride | |
| Rating | highest threshold reached | Gold ≥ 85, Silver ≥ 70, Bronze ≥ 55, Basic below (IDs `gold`, `silver`, `bronze`, `basic`) |
| Routing priority | straight line from score 0 to score 100; lower = preferred. An explicit `priority` on a route or network overrides it. | 1.4 at 0 → 0.4 at 100 |
| Trip score | ride-time-weighted average of the services' scores, minus deductions, clamped 0–100 | −5 per transfer; −1 per 100 m walking over 400 m; −0.5 per minute waiting over 5 min |

## Current ratings (draft, 14 Dec 2026)

`Ride length` shows the rating in km; the points columns count the points
that rating earns.

| Service | Lane | Boarding | Level | AC | Access. | Doors | Operation | Fare | Payment | Info | Ride length (km) | Points | Score | Rating | Priority |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Kereta (train default) | 20 | 10 | 0 | 8 | 3 | 4 | 15 | 5 | 4 | 6 | 0 → 10 pts | 85 | 89 | Gold | 0.52 |
| Metro Jabar Trans | 0 | 5 | 2 | 8 | 3 | 4 | 9 | 8 | 4 | 6 | 0 → 10 pts | 59 | 61 | Bronze | 0.79 |
| Shuttle (default) | 0 | 5 | 0 | 8 | 0 | 4 | 12 | 5 | 4 | 0 | 0 → 10 pts | 48 | 50 | Basic | 0.90 |
| Trans Metro Bandung | 0 | 0 | 0 | 4 | 0 | 4 | 4 | 5 | 4 | 2 | 0 → 10 pts | 33 | 34 | Basic | 1.06 |
| DAMRI (bus default) | 0 | 0 | 0 | 4 | 0 | 4 | 4 | 5 | 0 | 0 | 0 → 10 pts | 27 | 28 | Basic | 1.12 |
| Angkot (all angkot networks) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 → 10 pts | 10 | 10 | Basic | 1.30 |
| Elf, ride under 10 km | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 5 | 0 | 0 | 10 → 0 pts | 5 | 5 | Basic | 1.35 |
| Elf, ride 10 km or more | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 5 | 0 | 0 | 10 → 10 pts | 15 | 16 | Basic | 1.24 |

Each value above is a guess to be checked by TfB, in particular:
MJT floor height and on-board announcements, AC on TMB and DAMRI fleets,
level boarding and cashless payment on KA lokal, how strictly MJT and the
shuttles keep their timetables, route information at TMB stops, and elf's
10 km.

### Effect of the ride-length trial

Measured 14 Dec 2026 on 400 trips between stops served by both angkot and
elf (2–25 km apart, 09:00), elf rated 10 km:

| Element points | Top option changed | Angkot rides ≤ 10 km | Elf rides < 10 km | Angkot rides > 10 km | Elf rides ≥ 10 km |
|---|---|---|---|---|---|
| none | — | 387 | 4 | 149 | 108 |
| 10 (current) | 4 of 400 | 385 | 4 | 147 | 110 |
| 20 | 4 of 400 | 383 | 4 | 147 | 111 |
| 30 | 7 of 400 | 382 | 4 | 145 | 113 |

Elf already rarely wins rides under 10 km (its 20-minute headway decides
that), so the element changes few results; it mostly makes elf slightly
more attractive for long rides.

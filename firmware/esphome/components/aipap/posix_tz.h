#pragma once

// POSIX TZ strings for the feeding schedule (docs/DEVICES.md §8.4).
// No ESPHome dependency: the same code runs in the Linux tests.

#include <cstdint>

namespace esphome::aipap {

struct TzRule {
  char kind;  // 'M' month.week.day, 'J' day 1..365 without Feb 29, 'D' day 0..365
  int month, week, day;
  int32_t time_s;  // local time of the change
};

struct PosixTz {
  int32_t std_off{0};  // seconds east of UTC
  int32_t dst_off{0};
  bool has_dst{false};
  TzRule start{};
  TzRule end{};

  // False if the string is not understood. A zone with daylight saving must give both rules.
  bool parse(const char *text);
  int32_t offset_at(int64_t utc) const;
  // A local time skipped by a change maps to the moment right after the gap;
  // a repeated one maps to its first occurrence.
  int64_t to_utc(int64_t local) const;
  // Local calendar day as a day number since 1970-01-01.
  int64_t local_day(int64_t utc) const;
};

int64_t days_from_civil(int64_t year, int month, int day);
void civil_from_days(int64_t days, int &year, int &month, int &day);
int64_t floor_div(int64_t a, int64_t b);

}  // namespace esphome::aipap

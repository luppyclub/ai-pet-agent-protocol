#include "posix_tz.h"

#include <algorithm>

namespace esphome::aipap {

int64_t floor_div(int64_t a, int64_t b) { return a / b - ((a % b != 0 && (a < 0) != (b < 0)) ? 1 : 0); }

// Howard Hinnant's civil calendar formulas (public domain).
int64_t days_from_civil(int64_t year, int month, int day) {
  year -= month <= 2;
  const int64_t era = floor_div(year, 400);
  const int64_t yoe = year - era * 400;
  const int64_t doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1;
  const int64_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + doe - 719468;
}

void civil_from_days(int64_t days, int &year, int &month, int &day) {
  days += 719468;
  const int64_t era = floor_div(days, 146097);
  const int64_t doe = days - era * 146097;
  const int64_t yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
  const int64_t doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  const int64_t mp = (5 * doy + 2) / 153;
  day = static_cast<int>(doy - (153 * mp + 2) / 5 + 1);
  month = static_cast<int>(mp < 10 ? mp + 3 : mp - 9);
  year = static_cast<int>(yoe + era * 400 + (month <= 2));
}

namespace {

bool is_digit(char c) { return c >= '0' && c <= '9'; }
bool is_alpha(char c) { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'); }

bool number(const char *&p, int &out, int min, int max) {
  if (!is_digit(*p))
    return false;
  int value = 0;
  while (is_digit(*p)) {
    value = value * 10 + (*p++ - '0');
    if (value > max)
      return false;
  }
  out = value;
  return value >= min;
}

bool zone_name(const char *&p) {
  int length = 0;
  if (*p == '<') {
    p++;
    while (is_alpha(*p) || is_digit(*p) || *p == '+' || *p == '-') {
      p++;
      length++;
    }
    if (*p != '>')
      return false;
    p++;
  } else {
    while (is_alpha(*p)) {
      p++;
      length++;
    }
  }
  return length >= 3;
}

// [+-]hh[:mm[:ss]]
bool clock_value(const char *&p, int32_t &seconds, int max_hours) {
  int sign = 1;
  if (*p == '+' || *p == '-')
    sign = *p++ == '-' ? -1 : 1;
  int hours, minutes = 0, secs = 0;
  if (!number(p, hours, 0, max_hours))
    return false;
  if (*p == ':') {
    p++;
    if (!number(p, minutes, 0, 59))
      return false;
    if (*p == ':') {
      p++;
      if (!number(p, secs, 0, 59))
        return false;
    }
  }
  seconds = sign * (hours * 3600 + minutes * 60 + secs);
  return true;
}

bool rule(const char *&p, TzRule &out) {
  out = TzRule{'D', 0, 0, 0, 2 * 3600};
  if (*p == 'M') {
    p++;
    out.kind = 'M';
    if (!number(p, out.month, 1, 12) || *p++ != '.')
      return false;
    if (!number(p, out.week, 1, 5) || *p++ != '.')
      return false;
    if (!number(p, out.day, 0, 6))
      return false;
  } else if (*p == 'J') {
    p++;
    out.kind = 'J';
    if (!number(p, out.day, 1, 365))
      return false;
  } else if (!number(p, out.day, 0, 365)) {
    return false;
  }
  if (*p == '/') {
    p++;
    if (!clock_value(p, out.time_s, 167))
      return false;
  }
  return true;
}

bool leap(int year) { return (year % 4 == 0 && year % 100 != 0) || year % 400 == 0; }

// Local seconds of the change in the given year.
int64_t rule_local(const TzRule &r, int year) {
  int64_t day;
  if (r.kind == 'M') {
    const int64_t first = days_from_civil(year, r.month, 1);
    const int first_weekday = static_cast<int>((first % 7 + 11) % 7);  // 1970-01-01 was a Thursday
    day = first + (r.day - first_weekday + 7) % 7 + (r.week - 1) * 7;
    const int64_t next_month = r.month == 12 ? days_from_civil(year + 1, 1, 1) : days_from_civil(year, r.month + 1, 1);
    if (day >= next_month)
      day -= 7;  // week 5 means "last"
  } else {
    int n = r.day;
    if (r.kind == 'J')
      n = r.day - 1 + (leap(year) && r.day >= 60 ? 1 : 0);
    day = days_from_civil(year, 1, 1) + n;
  }
  return day * 86400 + r.time_s;
}

}  // namespace

bool PosixTz::parse(const char *text) {
  *this = PosixTz{};
  const char *p = text;
  int32_t west;
  if (!zone_name(p) || !clock_value(p, west, 24))
    return false;
  std_off = -west;
  if (*p == '\0') {
    dst_off = std_off;
    return true;
  }
  if (!zone_name(p))
    return false;
  has_dst = true;
  dst_off = std_off + 3600;
  if (*p != ',') {
    if (!clock_value(p, west, 24))
      return false;
    dst_off = -west;
  }
  if (*p++ != ',' || !rule(p, start))
    return false;
  if (*p++ != ',' || !rule(p, end))
    return false;
  return *p == '\0';
}

int32_t PosixTz::offset_at(int64_t utc) const {
  if (!has_dst)
    return std_off;
  int year, month, day;
  civil_from_days(floor_div(utc + std_off, 86400), year, month, day);
  const int64_t from = rule_local(start, year) - std_off;
  const int64_t to = rule_local(end, year) - dst_off;
  const bool dst = from < to ? (utc >= from && utc < to) : (utc >= from || utc < to);
  return dst ? dst_off : std_off;
}

int64_t PosixTz::to_utc(int64_t local) const {
  const int64_t a = local - std_off;
  const int64_t b = local - dst_off;
  const bool a_valid = offset_at(a) == std_off;
  const bool b_valid = offset_at(b) == dst_off;
  if (a_valid && b_valid)
    return std::min(a, b);
  if (a_valid)
    return a;
  if (b_valid)
    return b;
  // Skipped time: find the change between the two candidates.
  int64_t lo = std::min(a, b), hi = std::max(a, b);
  const int32_t after = offset_at(hi);
  while (hi - lo > 1) {
    const int64_t mid = lo + (hi - lo) / 2;
    if (offset_at(mid) == after)
      hi = mid;
    else
      lo = mid;
  }
  return hi;
}

int64_t PosixTz::local_day(int64_t utc) const { return floor_div(utc + offset_at(utc), 86400); }

}  // namespace esphome::aipap

#include "core.h"

#include <ArduinoJson.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <initializer_list>

namespace esphome::aipap {

namespace {

constexpr int64_t DAY_S = 86400;
constexpr int64_t SAME_ENTRY_EXEMPT_S = 22 * 3600;
constexpr int64_t SCHEDULE_GRACE_S = 15 * 60;
constexpr int64_t SAME_ENTRY_MIN_GAP_S = 3600;
constexpr int64_t MAX_EXPIRY_AHEAD_S = 10 * 60;
constexpr int64_t CLOCK_JUMP_S = 5;
constexpr int64_t AHEAD_AFTER_RESTART_S = 3600;
constexpr uint64_t EVENT_RESEND_MS = 60000;

const char *reason_name(Reason reason) {
  static const char *const NAMES[] = {
      "",           "invalid",        "unsupported",   "not_allowed",      "clock_unset", "expired",
      "expiry_too_far", "limits_unset", "fault",       "busy",             "below_step",  "portion_limit",
      "daily_limit", "above_ceiling", "schedule_invalid", "jam",           "interrupted", "missed",
  };
  return NAMES[static_cast<int>(reason)];
}

const char *source_name(Source source) {
  return source == Source::SCHEDULE ? "schedule" : source == Source::COMMAND ? "command" : "button";
}

const char *actor_name(Actor actor) {
  return actor == Actor::OWNER ? "owner" : actor == Actor::HELPER ? "helper" : "assistant";
}

template<size_t N> void copy_text(char (&out)[N], const char *text) {
  std::snprintf(out, N, "%s", text != nullptr ? text : "");
}

bool id_chars(const char *text, size_t min, size_t max) {
  if (text == nullptr)
    return false;
  size_t length = 0;
  for (; text[length] != '\0'; length++) {
    const char c = text[length];
    const bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
    if (!ok || length >= max)
      return false;
  }
  return length >= min;
}

bool only_fields(JsonObjectConst object, std::initializer_list<const char *> allowed) {
  for (JsonPairConst pair : object) {
    bool known = false;
    for (const char *name : allowed)
      known = known || std::strcmp(pair.key().c_str(), name) == 0;
    if (!known)
      return false;
  }
  return true;
}

bool grams(JsonVariantConst value, uint16_t &out) {
  if (!value.is<uint16_t>() || value.as<uint16_t>() == 0)
    return false;
  out = value.as<uint16_t>();
  return true;
}

// "HH:MM" as minutes of the day, -1 if malformed.
int time_of_day(const char *text) {
  if (text == nullptr || std::strlen(text) != 5 || text[2] != ':')
    return -1;
  for (int i : {0, 1, 3, 4}) {
    if (text[i] < '0' || text[i] > '9')
      return -1;
  }
  const int hours = (text[0] - '0') * 10 + text[1] - '0';
  const int minutes = (text[3] - '0') * 10 + text[4] - '0';
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : -1;
}

// An actor or confirmed_by object.
bool person(JsonVariantConst value, bool allow_assistant) {
  if (!value.is<JsonObjectConst>() || !only_fields(value.as<JsonObjectConst>(), {"type", "id", "grant_id"}))
    return false;
  const char *type = value["type"].as<const char *>();
  if (type == nullptr || !valid_id(value["id"].as<const char *>()))
    return false;
  const bool helper = std::strcmp(type, "helper") == 0;
  if (!helper && std::strcmp(type, "owner") != 0 && !(allow_assistant && std::strcmp(type, "assistant") == 0))
    return false;
  if (!value["grant_id"].isNull() || helper)
    return valid_id(value["grant_id"].as<const char *>());
  return true;
}

struct Parsed {
  Actor actor{Actor::NONE};
  int64_t expires_at{0};
  uint16_t amount_g{0};
  uint16_t portion_max_g{0};
  uint16_t daily_max_g{0};
  const char *timezone{nullptr};
  size_t entry_count{0};
  Entry entries[MAX_ENTRIES]{};
  bool too_many{false};
  bool duplicate_entry{false};
};

enum class CommandType { FEED, SET_LIMITS, SET_SCHEDULE };

// Step 5 of the command checks: missing, unknown, or malformed fields.
bool parse_command(JsonObjectConst command, CommandType type, const std::string &device_id, Parsed &out) {
  if (!only_fields(command, {"aipap_version", "device_id", "command_id", "type", "actor", "confirmed_by", "issued_at",
                             "expires_at", "params"}))
    return false;
  const char *device = command["device_id"].as<const char *>();
  if (device == nullptr || device_id != device)
    return false;
  if (!person(command["actor"], true))
    return false;
  if (!command["confirmed_by"].isNull() && !person(command["confirmed_by"], false))
    return false;
  const char *actor = command["actor"]["type"].as<const char *>();
  out.actor = std::strcmp(actor, "owner") == 0    ? Actor::OWNER
              : std::strcmp(actor, "helper") == 0 ? Actor::HELPER
                                                  : Actor::ASSISTANT;
  int64_t issued_at;
  if (!parse_timestamp(command["issued_at"].as<const char *>(), issued_at) ||
      !parse_timestamp(command["expires_at"].as<const char *>(), out.expires_at))
    return false;
  if (!command["params"].is<JsonObjectConst>())
    return false;
  JsonObjectConst params = command["params"].as<JsonObjectConst>();

  if (type == CommandType::FEED)
    return only_fields(params, {"amount_g"}) && grams(params["amount_g"], out.amount_g);
  if (type == CommandType::SET_LIMITS) {
    return only_fields(params, {"portion_max_g", "daily_max_g"}) && grams(params["portion_max_g"], out.portion_max_g) &&
           grams(params["daily_max_g"], out.daily_max_g);
  }

  out.timezone = params["timezone"].as<const char *>();
  PosixTz tz;
  if (!only_fields(params, {"timezone", "entries"}) || out.timezone == nullptr || std::strlen(out.timezone) > 64 ||
      !tz.parse(out.timezone) || !params["entries"].is<JsonArrayConst>())
    return false;
  for (JsonVariantConst item : params["entries"].as<JsonArrayConst>()) {
    if (!item.is<JsonObjectConst>() || !only_fields(item.as<JsonObjectConst>(), {"entry_id", "time", "amount_g"}))
      return false;
    const char *id = item["entry_id"].as<const char *>();
    const int minutes = time_of_day(item["time"].as<const char *>());
    uint16_t amount;
    if (!id_chars(id, 1, 32) || minutes < 0 || !grams(item["amount_g"], amount))
      return false;
    if (out.entry_count == MAX_ENTRIES) {
      out.too_many = true;
      continue;
    }
    for (size_t i = 0; i < out.entry_count; i++)
      out.duplicate_entry = out.duplicate_entry || std::strcmp(out.entries[i].id, id) == 0;
    Entry &entry = out.entries[out.entry_count++];
    copy_text(entry.id, id);
    entry.minutes = static_cast<uint16_t>(minutes);
    entry.amount_g = amount;
  }
  return true;
}

void set_time(JsonDocument &doc, const char *key, int64_t at) {
  if (at == 0)
    doc[key] = nullptr;
  else
    doc[key] = format_timestamp(at);
}

std::string to_json(const JsonDocument &doc) {
  std::string out;
  serializeJson(doc, out);
  return out;
}

}  // namespace

bool valid_id(const char *text) { return id_chars(text, 8, 64); }

bool parse_timestamp(const char *text, int64_t &out) {
  if (text == nullptr || std::strlen(text) != 20)
    return false;
  static const char SHAPE[] = "0000-00-00T00:00:00Z";
  for (int i = 0; i < 20; i++) {
    if (SHAPE[i] == '0' ? (text[i] < '0' || text[i] > '9') : text[i] != SHAPE[i])
      return false;
  }
  auto two = [text](int i) { return (text[i] - '0') * 10 + text[i + 1] - '0'; };
  const int year = two(0) * 100 + two(2), month = two(5), day = two(8);
  const int hour = two(11), minute = two(14), second = two(17);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59)
    return false;
  const int64_t days = days_from_civil(year, month, day);
  int y, m, d;
  civil_from_days(days, y, m, d);
  if (m != month || d != day)
    return false;
  out = days * DAY_S + hour * 3600 + minute * 60 + second;
  return true;
}

std::string format_timestamp(int64_t utc) {
  const int64_t days = floor_div(utc, DAY_S);
  const int rest = static_cast<int>(utc - days * DAY_S);
  int year, month, day;
  civil_from_days(days, year, month, day);
  char buffer[40];
  std::snprintf(buffer, sizeof(buffer), "%04d-%02d-%02dT%02d:%02d:%02dZ", year, month, day, rest / 3600,
                rest / 60 % 60, rest % 60);
  return buffer;
}

void Feeder::begin() {
  this->port_.motor(false);
  const bool loaded = this->port_.load_state(this->state_) && this->state_.magic == STATE_MAGIC &&
                      this->state_.version == STATE_VERSION && this->config_.device_id == this->state_.device_id;
  if (!loaded) {
    // New device or new pairing: nothing is dispensed until the owner sets limits.
    std::memset(static_cast<void *>(&this->state_), 0, sizeof(this->state_));
    this->state_.magic = STATE_MAGIC;
    this->state_.version = STATE_VERSION;
    copy_text(this->state_.device_id, this->config_.device_id.c_str());
    this->state_.event_head = this->state_.event_next = 1;
    this->persist_();
  }
  this->recover_pending_ = this->state_.inflight.active;
}

// Power was lost while the motor ran: report it and do not run it again.
void Feeder::recover_() {
  if (!this->recover_pending_)
    return;
  this->recover_pending_ = false;
  const int64_t now = this->port_.wall_s();
  const InFlight flight = this->state_.inflight;
  this->state_.inflight = InFlight{};
  CommandSlot *slot = flight.command_id[0] != '\0' ? this->find_command_(flight.command_id) : nullptr;
  if (slot != nullptr) {
    slot->status = Status::FAILED;
    slot->reason = Reason::INTERRUPTED;
    slot->has_dispensed = true;
    slot->dispensed_g = -1;
    slot->at = now;
  }
  EventRecord event{};
  event.type = EventType::FAILED;
  event.source = flight.source;
  event.reason = Reason::INTERRUPTED;
  event.amount_g = -1;
  copy_text(event.entry_id, flight.entry_id);
  copy_text(event.command_id, flight.command_id);
  this->push_event_(event, now);
  this->persist_();
}

// Called before anything that looks at the dispense in progress.
void Feeder::settle_() {
  this->recover_();
  if (this->state_.inflight.active && this->port_.motor_cut_off())
    this->finish_dispense_(Reason::INTERRUPTED);
}

// The clock was ahead before a restart and is right now: there was no jump to measure. Stored
// times that lie ahead of it would block feeding until that date.
void Feeder::drop_future_times_(int64_t now) {
  auto ahead = [now](int64_t ts) { return ts - now > AHEAD_AFTER_RESTART_S; };
  bool changed = false;
  int64_t newest = 0;
  for (const Record &record : this->state_.records) {
    if (record.amount_g != 0 && ahead(record.ts))
      newest = std::max(newest, record.ts);
  }
  for (Record &record : this->state_.records) {
    if (record.amount_g == 0 || !ahead(record.ts))
      continue;
    // A record that was over when the newest one was made stays over. The others count for
    // another full window.
    if (newest - record.ts >= DAY_S)
      record.amount_g = 0;
    else
      record.ts = now;
    changed = true;
  }
  for (CommandSlot &slot : this->state_.commands) {
    if (slot.id[0] != '\0' && ahead(slot.stored_ts)) {
      slot.stored_ts = now;
      changed = true;
    }
  }
  bool schedule_ahead = ahead(this->state_.schedule_stored_at);
  for (Entry &entry : this->state_.entries) {
    if (ahead(entry.handled_ts)) {
      entry.handled_ts = 0;
      schedule_ahead = true;
    }
  }
  if (schedule_ahead) {
    this->state_.schedule_stored_at = now;  // meals that passed today are not caught up
    changed = true;
  }
  if (changed)
    this->persist_();
}

// Real elapsed time must not depend on the wall clock. While powered, a jump of the wall clock
// (wrong NTP, a corrected RTC) is measured against the monotonic timer and every stored time
// moves with it, so ages stay the same.
bool Feeder::sync_clock_(int64_t &now) {
  now = this->port_.wall_s();
  if (now == 0)
    return false;
  const uint64_t mono = this->port_.mono_ms();
  if (this->clock_based_) {
    const int64_t jump = now - (this->base_wall_ + static_cast<int64_t>((mono - this->base_mono_) / 1000));
    if (jump <= CLOCK_JUMP_S && jump >= -CLOCK_JUMP_S)
      return true;
    auto move = [jump](int64_t &ts) {
      if (ts != 0)
        ts += jump;
    };
    for (Record &record : this->state_.records)
      move(record.ts);
    for (CommandSlot &slot : this->state_.commands)
      move(slot.stored_ts);
    for (Entry &entry : this->state_.entries)
      move(entry.handled_ts);
    move(this->state_.schedule_stored_at);
    this->persist_();
  } else {
    this->drop_future_times_(now);  // the first valid time since the restart
  }
  this->clock_based_ = true;
  this->base_wall_ = now;
  this->base_mono_ = mono;
  return true;
}

uint32_t Feeder::used_g_(int64_t now, const char *scheduled_entry) const {
  uint32_t used = 0;
  const Record *previous = nullptr;
  for (const Record &record : this->state_.records) {
    // Without a clock no age is known, so everything counts.
    if (record.amount_g == 0 || (now != 0 && now - record.ts >= DAY_S))
      continue;
    used += record.amount_g;
    if (scheduled_entry != nullptr && std::strcmp(record.entry_id, scheduled_entry) == 0 &&
        (previous == nullptr || record.ts > previous->ts))
      previous = &record;
  }
  // A daily schedule must not block itself: docs/DEVICES.md §8.2.
  if (previous != nullptr && now - previous->ts > SAME_ENTRY_EXEMPT_S)
    used -= previous->amount_g;
  return used;
}

Reason Feeder::feed_check_(int64_t now, uint32_t amount_g, const char *scheduled_entry, uint16_t &rounded) const {
  if (!this->state_.limits_set)
    return Reason::LIMITS_UNSET;
  if (this->state_.jammed)
    return Reason::FAULT;
  if (this->state_.inflight.active)
    return Reason::BUSY;
  // The ceiling is checked again here in case a new firmware lowered it.
  if (amount_g > std::min(this->state_.portion_max_g, this->config_.ceiling_portion_g))
    return Reason::PORTION_LIMIT;
  rounded = static_cast<uint16_t>(amount_g - amount_g % this->step_g());
  if (rounded == 0)
    return Reason::BELOW_STEP;
  if (this->used_g_(now, scheduled_entry) + rounded >
      std::min(this->state_.daily_max_g, this->config_.ceiling_daily_g))
    return Reason::DAILY_LIMIT;
  return Reason::NONE;
}

Reason Feeder::start_dispense_(int64_t now, Source source, uint16_t amount_g, const char *entry_id,
                               const char *command_id, Actor actor) {
  Record *record = nullptr;
  for (Record &candidate : this->state_.records) {
    if (candidate.amount_g == 0 || now - candidate.ts >= DAY_S) {
      record = &candidate;
      break;
    }
  }
  if (record == nullptr)
    return Reason::BUSY;
  record->ts = now;
  record->amount_g = amount_g;
  copy_text(record->entry_id, entry_id);
  InFlight &flight = this->state_.inflight;
  flight = InFlight{};
  flight.active = true;
  flight.source = source;
  flight.actor = actor;
  flight.amount_g = amount_g;
  copy_text(flight.entry_id, entry_id);
  copy_text(flight.command_id, command_id);
  // Stored before the motor moves. If it cannot be stored the record stays counted.
  if (!this->persist_()) {
    flight = InFlight{};
    return Reason::BUSY;
  }
  this->dispense_step_g_ = this->step_g();
  this->pulses_ = 0;
  this->pulses_target_ = amount_g / this->dispense_step_g_;
  this->last_pulse_ms_ = this->port_.mono_ms();
  this->port_.motor(true);
  return Reason::NONE;
}

void Feeder::finish_dispense_(Reason failure) {
  this->port_.motor(false);
  int64_t now;
  this->sync_clock_(now);
  const InFlight flight = this->state_.inflight;
  this->state_.inflight = InFlight{};
  const uint32_t dispensed = this->pulses_ * this->dispense_step_g_;

  EventRecord event{};
  event.source = flight.source;
  event.actor = flight.actor;
  copy_text(event.entry_id, flight.entry_id);
  copy_text(event.command_id, flight.command_id);
  if (failure == Reason::NONE) {
    event.type = EventType::DISPENSED;
    event.amount_g = flight.amount_g;
  } else {
    event.type = EventType::FAILED;
    event.reason = failure;
    if (failure == Reason::INTERRUPTED) {
      event.amount_g = -1;  // pulses were lost; nothing is jammed
    } else {
      this->state_.jammed = true;
      event.amount_g = static_cast<int32_t>(dispensed);
    }
  }

  CommandSlot *slot = flight.command_id[0] != '\0' ? this->find_command_(flight.command_id) : nullptr;
  if (slot != nullptr) {
    slot->status = failure == Reason::NONE ? Status::DONE : Status::FAILED;
    slot->reason = failure;
    slot->has_dispensed = true;
    slot->dispensed_g = event.amount_g;
    slot->at = now;
  }
  this->push_event_(event, now);
  this->persist_();
  if (slot != nullptr)
    this->publish_reply_(*slot);
  this->publish_state_();
  this->pump_events_();
}

void Feeder::on_pulse() {
  this->settle_();
  if (!this->dispensing())
    return;
  this->pulses_++;
  this->last_pulse_ms_ = this->port_.mono_ms();
  if (this->pulses_ >= this->pulses_target_)
    this->finish_dispense_(Reason::NONE);
}

void Feeder::run_schedule_(int64_t now) {
  PosixTz tz;
  if (!this->state_.schedule_set || !tz.parse(this->state_.timezone))
    return;
  for (size_t i = 0; i < this->state_.entry_count; i++) {
    Entry &entry = this->state_.entries[i];
    int64_t day = tz.local_day(now);
    int64_t due = tz.to_utc(day * DAY_S + entry.minutes * 60);
    if (due > now)
      due = tz.to_utc(--day * DAY_S + entry.minutes * 60);
    if (due > now || due <= this->state_.schedule_stored_at)
      continue;
    // Once per local date, and never again within an hour: a clock correction around midnight
    // moves handled_ts into another date.
    if (entry.handled_ts != 0 &&
        (due - entry.handled_ts < SAME_ENTRY_MIN_GAP_S || tz.local_day(entry.handled_ts) == tz.local_day(due)))
      continue;

    Reason reason;
    uint16_t rounded = 0;
    if (now - due > SCHEDULE_GRACE_S) {
      reason = this->waited_busy_[i] ? Reason::BUSY : Reason::MISSED;
    } else if (this->state_.inflight.active) {
      this->waited_busy_[i] = true;
      continue;
    } else {
      reason = this->feed_check_(now, entry.amount_g, entry.id, rounded);
    }
    this->waited_busy_[i] = false;
    entry.handled_ts = due;
    if (reason == Reason::NONE)
      reason = this->start_dispense_(now, Source::SCHEDULE, rounded, entry.id, "", Actor::NONE);
    if (reason == Reason::NONE)
      continue;
    EventRecord event{};
    event.type = EventType::SKIPPED;
    event.reason = reason;
    copy_text(event.entry_id, entry.id);
    this->push_event_(event, now);
    this->persist_();
    this->publish_state_();
  }
}

void Feeder::tick() {
  this->settle_();
  if (this->dispensing() && this->port_.mono_ms() - this->last_pulse_ms_ >= this->config_.pulse_timeout_ms)
    this->finish_dispense_(Reason::JAM);
  int64_t now;
  const bool clock_ok = this->sync_clock_(now);
  if (clock_ok)
    this->run_schedule_(now);
  if (clock_ok != this->published_clock_ok_ || this->used_g_(now, nullptr) != this->published_used_g_)
    this->publish_state_();
  this->pump_events_();
}

CommandSlot *Feeder::find_command_(const char *id) {
  for (CommandSlot &slot : this->state_.commands) {
    if (slot.id[0] != '\0' && std::strcmp(slot.id, id) == 0)
      return &slot;
  }
  return nullptr;
}

// A free slot, or the oldest one that is expired and not among the last 32 answers.
CommandSlot *Feeder::free_command_slot_(int64_t now) {
  CommandSlot *oldest = nullptr;
  for (CommandSlot &slot : this->state_.commands) {
    if (slot.id[0] == '\0')
      return &slot;
    if (slot.status == Status::EXECUTING || slot.order + 31 > this->state_.command_order)
      continue;
    if (now == 0 || now < slot.expires_at || now - slot.stored_ts < static_cast<int64_t>(slot.hold_s))
      continue;
    if (oldest == nullptr || slot.order < oldest->order)
      oldest = &slot;
  }
  return oldest;
}

void Feeder::publish_reply_(const CommandSlot &slot) {
  JsonDocument doc;
  doc["aipap_version"] = "0.2";
  doc["device_id"] = this->config_.device_id;
  doc["command_id"] = slot.id;
  set_time(doc, "at", slot.at);
  doc["status"] = slot.status == Status::DONE ? "done" : slot.status == Status::FAILED ? "failed" : "rejected";
  if (slot.status != Status::DONE)
    doc["reason"] = reason_name(slot.reason);
  if (slot.has_dispensed) {
    if (slot.dispensed_g < 0)
      doc["dispensed_g"] = nullptr;
    else
      doc["dispensed_g"] = slot.dispensed_g;
  }
  this->port_.publish("reply", to_json(doc), false);
}

void Feeder::on_command(const std::string &payload) {
  this->settle_();
  // 1. Ignore what cannot be answered.
  if (payload.size() > MAX_PAYLOAD)
    return;
  JsonDocument doc;
  if (deserializeJson(doc, payload) != DeserializationError::Ok || !doc.is<JsonObject>())
    return;
  JsonObjectConst command = doc.as<JsonObjectConst>();
  const char *id = command["command_id"].as<const char *>();
  if (!valid_id(id))
    return;
  const char *device = command["device_id"].as<const char *>();
  if (device != nullptr && this->config_.device_id != device)
    return;
  int64_t now;
  const bool clock_ok = this->sync_clock_(now);

  // 2. A repeated command gets the stored reply and does nothing else.
  CommandSlot *known = this->find_command_(id);
  if (known != nullptr) {
    if (known->status != Status::EXECUTING)
      this->publish_reply_(*known);
    return;
  }
  CommandSlot *slot = this->free_command_slot_(now);
  if (slot == nullptr) {
    CommandSlot busy{};
    copy_text(busy.id, id);
    busy.at = now;
    busy.status = Status::REJECTED;
    busy.reason = Reason::BUSY;
    this->publish_reply_(busy);  // not stored
    return;
  }

  Parsed parsed;
  CommandType type = CommandType::FEED;
  Reason reason = Reason::NONE;

  // 3. Unknown major version or type.
  const char *version = command["aipap_version"].as<const char *>();
  const char *name = command["type"].as<const char *>();
  if (version != nullptr && std::strchr(version, '.') != nullptr && std::strncmp(version, "0.", 2) != 0)
    reason = Reason::UNSUPPORTED;
  if (name != nullptr) {
    if (std::strcmp(name, "feeder.set_limits") == 0)
      type = CommandType::SET_LIMITS;
    else if (std::strcmp(name, "feeder.set_schedule") == 0)
      type = CommandType::SET_SCHEDULE;
    else if (std::strcmp(name, "feeder.feed") != 0)
      reason = Reason::UNSUPPORTED;
  }
  // 4. Actor rules.
  const char *actor = command["actor"]["type"].as<const char *>();
  if (reason == Reason::NONE && actor != nullptr && name != nullptr) {
    const bool assistant = std::strcmp(actor, "assistant") == 0;
    const bool limited = assistant || std::strcmp(actor, "helper") == 0;
    if ((limited && type != CommandType::FEED) || (assistant && command["confirmed_by"].isNull()))
      reason = Reason::NOT_ALLOWED;
  }
  // 5. Fields.
  const bool version_ok = version != nullptr && std::strncmp(version, "0.", 2) == 0 && version[2] >= '0' &&
                          version[2] <= '9';
  const bool parsed_ok = reason == Reason::NONE && name != nullptr && version_ok &&
                         parse_command(command, type, this->config_.device_id, parsed);
  if (reason == Reason::NONE && !parsed_ok)
    reason = Reason::INVALID;
  // A rejected command is kept until its expiry too.
  if (parsed.expires_at == 0)
    parse_timestamp(command["expires_at"].as<const char *>(), parsed.expires_at);
  // 6 to 8. Clock and lifetime.
  if (reason == Reason::NONE) {
    if (!clock_ok)
      reason = Reason::CLOCK_UNSET;
    else if (now >= parsed.expires_at)
      reason = Reason::EXPIRED;
    else if (parsed.expires_at - now > MAX_EXPIRY_AHEAD_S)
      reason = Reason::EXPIRY_TOO_FAR;
  }

  *slot = CommandSlot{};
  copy_text(slot->id, id);
  slot->order = ++this->state_.command_order;
  slot->expires_at = parsed.expires_at;
  slot->stored_ts = now;
  slot->hold_s = static_cast<uint32_t>(
      std::clamp<int64_t>(clock_ok ? parsed.expires_at - now : 0, 0, MAX_EXPIRY_AHEAD_S));
  slot->at = now;

  // 9. Checks of the command type.
  Changed changed = Changed::NONE;
  if (reason == Reason::NONE && type == CommandType::FEED) {
    uint16_t rounded = 0;
    reason = this->feed_check_(now, parsed.amount_g, nullptr, rounded);
    if (reason == Reason::NONE) {
      slot->status = Status::EXECUTING;
      reason = this->start_dispense_(now, Source::COMMAND, rounded, "", slot->id, parsed.actor);
      if (reason == Reason::NONE) {
        this->publish_state_();
        return;  // answered when the motor stops
      }
    }
  } else if (reason == Reason::NONE && type == CommandType::SET_LIMITS) {
    if (parsed.portion_max_g > parsed.daily_max_g || parsed.portion_max_g < this->step_g()) {
      reason = Reason::INVALID;
    } else if (parsed.portion_max_g > this->config_.ceiling_portion_g ||
               parsed.daily_max_g > this->config_.ceiling_daily_g) {
      reason = Reason::ABOVE_CEILING;
    } else {
      this->state_.limits_set = true;
      this->state_.portion_max_g = parsed.portion_max_g;
      this->state_.daily_max_g = parsed.daily_max_g;
      changed = Changed::LIMITS;
    }
  } else if (reason == Reason::NONE) {
    uint32_t total = 0;
    bool over_portion = false, under_step = false;
    for (size_t i = 0; i < parsed.entry_count; i++) {
      const uint16_t amount = parsed.entries[i].amount_g;
      over_portion = over_portion || amount > this->state_.portion_max_g;
      under_step = under_step || amount < this->step_g();
      total += amount - amount % this->step_g();
    }
    if (!this->state_.limits_set) {
      reason = Reason::LIMITS_UNSET;
    } else if (parsed.too_many || parsed.entry_count > this->config_.schedule_max_entries || parsed.duplicate_entry) {
      reason = Reason::SCHEDULE_INVALID;
    } else if (over_portion) {
      reason = Reason::PORTION_LIMIT;
    } else if (under_step) {
      reason = Reason::BELOW_STEP;
    } else if (total > this->state_.daily_max_g) {
      reason = Reason::DAILY_LIMIT;
    } else {
      // An entry that keeps its id keeps the date of its last run.
      for (size_t i = 0; i < parsed.entry_count; i++) {
        for (size_t j = 0; j < this->state_.entry_count; j++) {
          if (std::strcmp(parsed.entries[i].id, this->state_.entries[j].id) == 0)
            parsed.entries[i].handled_ts = this->state_.entries[j].handled_ts;
        }
      }
      std::memcpy(this->state_.entries, parsed.entries, sizeof(this->state_.entries));
      std::memset(this->waited_busy_, 0, sizeof(this->waited_busy_));
      this->state_.entry_count = static_cast<uint8_t>(parsed.entry_count);
      this->state_.schedule_set = true;
      this->state_.schedule_stored_at = now;
      copy_text(this->state_.timezone, parsed.timezone);
      changed = Changed::SCHEDULE;
    }
  }

  slot->status = reason == Reason::NONE ? Status::DONE : Status::REJECTED;
  slot->reason = reason;
  if (changed != Changed::NONE) {
    EventRecord event{};
    event.type = EventType::CONFIG_CHANGED;
    event.changed = changed;
    copy_text(event.command_id, id);
    this->push_event_(event, now);
  }
  this->persist_();
  this->publish_reply_(*slot);
  if (changed != Changed::NONE) {
    this->publish_state_();
    this->pump_events_();
  }
}

bool Feeder::button_feed() {
  this->settle_();
  int64_t now;
  uint16_t rounded = 0;
  if (!this->sync_clock_(now) || !this->state_.limits_set)
    return false;
  const uint16_t amount = std::min(this->config_.button_portion_g, this->state_.portion_max_g);
  if (this->feed_check_(now, amount, nullptr, rounded) != Reason::NONE ||
      this->start_dispense_(now, Source::BUTTON, rounded, "", "", Actor::NONE) != Reason::NONE)
    return false;
  this->publish_state_();
  return true;
}

void Feeder::clear_fault() {
  if (!this->state_.jammed)
    return;
  this->state_.jammed = false;
  this->persist_();
  this->publish_state_();
}

bool Feeder::set_step_g(uint16_t step_g) {
  if (step_g == 0 || step_g > this->config_.ceiling_portion_g || this->state_.inflight.active)
    return false;
  if (step_g == this->step_g())
    return true;
  this->state_.step_g = step_g;
  this->persist_();
  this->publish_description_();
  return true;
}

void Feeder::set_food_low(bool low) {
  if (low == this->state_.food_low)
    return;
  this->state_.food_low = low;
  if (low) {
    int64_t now;
    this->sync_clock_(now);
    EventRecord event{};
    event.type = EventType::FOOD_LOW;
    this->push_event_(event, now);
  }
  this->persist_();
  this->publish_state_();
  this->pump_events_();
}

// Stored before it is sent. The caller saves the state, which holds the sequence numbers.
void Feeder::push_event_(EventRecord &event, int64_t now) {
  event.seq = this->state_.event_next;
  event.at = now;
  if (this->state_.event_next - this->state_.event_head >= EVENT_SLOTS) {
    this->state_.event_head++;
    this->state_.events_dropped++;
    this->event_sent_ = false;
  }
  if (!this->port_.save_event(event.seq % EVENT_SLOTS, event)) {
    this->state_.events_dropped++;
    return;
  }
  this->state_.event_next++;
}

void Feeder::pump_events_() {
  if (!this->connected_ || this->state_.event_head == this->state_.event_next)
    return;
  const uint64_t mono = this->port_.mono_ms();
  if (this->event_sent_ && mono - this->event_sent_ms_ < EVENT_RESEND_MS)
    return;
  EventRecord event{};
  if (!this->port_.load_event(this->state_.event_head % EVENT_SLOTS, event) || event.seq != this->state_.event_head) {
    this->state_.event_head++;
    this->state_.events_dropped++;
    this->persist_();
    return;
  }

  static const char *const TYPES[] = {"feeder.dispensed", "feeder.skipped", "feeder.failed", "feeder.food_low",
                                      "config.changed"};
  JsonDocument doc;
  doc["aipap_version"] = "0.2";
  doc["device_id"] = this->config_.device_id;
  doc["seq"] = event.seq;
  set_time(doc, "occurred_at", event.at);
  doc["type"] = TYPES[static_cast<int>(event.type)];
  JsonObject data = doc["data"].to<JsonObject>();
  switch (event.type) {
    case EventType::DISPENSED:
      data["source"] = source_name(event.source);
      data["amount_g"] = event.amount_g;
      data["measurement"] = "calibrated";
      break;
    case EventType::SKIPPED:
      data["reason"] = reason_name(event.reason);
      break;
    case EventType::FAILED:
      data["source"] = source_name(event.source);
      data["reason"] = reason_name(event.reason);
      if (event.amount_g < 0)
        data["dispensed_g"] = nullptr;
      else
        data["dispensed_g"] = event.amount_g;
      break;
    case EventType::CONFIG_CHANGED:
      data["changed"] = event.changed == Changed::LIMITS ? "limits" : "schedule";
      break;
    case EventType::FOOD_LOW:
      break;
  }
  if (event.entry_id[0] != '\0')
    data["entry_id"] = event.entry_id;
  if (event.command_id[0] != '\0')
    data["command_id"] = event.command_id;
  if (event.type == EventType::DISPENSED && event.source == Source::COMMAND)
    data["actor_type"] = actor_name(event.actor);
  this->event_sent_ = true;
  this->event_sent_ms_ = mono;
  this->port_.publish("event", to_json(doc), false);
}

void Feeder::on_event_ack(const std::string &payload) {
  JsonDocument doc;
  if (payload.size() > MAX_PAYLOAD || deserializeJson(doc, payload) != DeserializationError::Ok)
    return;
  const char *device = doc["device_id"].as<const char *>();
  if (device == nullptr || this->config_.device_id != device || !doc["seq"].is<uint32_t>())
    return;
  if (this->state_.event_head == this->state_.event_next || doc["seq"].as<uint32_t>() != this->state_.event_head)
    return;
  this->state_.event_head++;
  this->event_sent_ = false;
  this->persist_();
  this->publish_state_();
  this->pump_events_();
}

void Feeder::on_connected() {
  this->settle_();
  this->connected_ = true;
  this->event_sent_ = false;
  this->publish_description_();
  this->publish_state_();
  this->pump_events_();
}

void Feeder::publish_description_() {
  JsonDocument doc;
  doc["aipap_version"] = "0.2";
  doc["device_id"] = this->config_.device_id;
  if (!this->config_.manufacturer.empty())
    doc["manufacturer"] = this->config_.manufacturer;
  if (!this->config_.model.empty())
    doc["model"] = this->config_.model;
  doc["firmware"]["name"] = this->config_.firmware_name;
  doc["firmware"]["version"] = this->config_.firmware_version;
  JsonObject feeder = doc["capabilities"]["feeder"].to<JsonObject>();
  feeder["step_g"] = this->step_g();
  feeder["ceiling"]["portion_max_g"] = this->config_.ceiling_portion_g;
  feeder["ceiling"]["daily_max_g"] = this->config_.ceiling_daily_g;
  feeder["schedule_max_entries"] = this->config_.schedule_max_entries;
  feeder["sensing"] = "motor";
  this->port_.publish("description", to_json(doc), true);
}

void Feeder::publish_state_() {
  int64_t now;
  const bool clock_ok = this->sync_clock_(now);
  this->published_clock_ok_ = clock_ok;
  this->published_used_g_ = this->used_g_(now, nullptr);
  JsonDocument doc;
  doc["aipap_version"] = "0.2";
  doc["device_id"] = this->config_.device_id;
  set_time(doc, "at", now);
  doc["clock"] = clock_ok ? "ok" : "unset";
  doc["events_pending"] = this->state_.event_next - this->state_.event_head;
  doc["events_dropped"] = this->state_.events_dropped;
  JsonObject feeder = doc["feeder"].to<JsonObject>();
  if (this->state_.limits_set) {
    feeder["limits"]["portion_max_g"] = this->state_.portion_max_g;
    feeder["limits"]["daily_max_g"] = this->state_.daily_max_g;
  } else {
    feeder["limits"] = nullptr;
  }
  feeder["used_g"] = this->published_used_g_;
  if (this->state_.schedule_set) {
    feeder["schedule"]["timezone"] = this->state_.timezone;
    JsonArray entries = feeder["schedule"]["entries"].to<JsonArray>();
    for (size_t i = 0; i < this->state_.entry_count; i++) {
      const Entry &entry = this->state_.entries[i];
      char at[12];
      std::snprintf(at, sizeof(at), "%02u:%02u", static_cast<unsigned>(entry.minutes / 60),
                    static_cast<unsigned>(entry.minutes % 60));
      JsonObject item = entries.add<JsonObject>();
      item["entry_id"] = entry.id;
      item["time"] = at;
      item["amount_g"] = entry.amount_g;
    }
  } else {
    feeder["schedule"] = nullptr;
  }
  feeder["food"] = this->state_.food_low ? "low" : "unknown";
  if (this->state_.jammed)
    feeder["fault"] = "jam";
  else
    feeder["fault"] = nullptr;
  this->port_.publish("state", to_json(doc), true);
}

}  // namespace esphome::aipap

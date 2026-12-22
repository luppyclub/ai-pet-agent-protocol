#pragma once

// Feeder logic of the AIPAP device profile 0.2 (docs/DEVICES.md). It has no ESPHome
// dependency: the component in aipap.cpp and the Linux tests give it a Port.

#include <cstddef>
#include <cstdint>
#include <string>

#include "posix_tz.h"

namespace esphome::aipap {

constexpr size_t MAX_ENTRIES = 16;
constexpr size_t MAX_RECORDS = 64;    // dispenses counted in one 24 h window
constexpr size_t COMMAND_SLOTS = 40;  // the profile requires at least 32
constexpr size_t EVENT_SLOTS = 128;   // the profile requires at least 100
constexpr size_t MAX_PAYLOAD = 4096;

enum class Reason : uint8_t {
  NONE,
  INVALID,
  UNSUPPORTED,
  NOT_ALLOWED,
  CLOCK_UNSET,
  EXPIRED,
  EXPIRY_TOO_FAR,
  LIMITS_UNSET,
  FAULT,
  BUSY,
  BELOW_STEP,
  PORTION_LIMIT,
  DAILY_LIMIT,
  ABOVE_CEILING,
  SCHEDULE_INVALID,
  JAM,
  INTERRUPTED,
  MISSED,
};

enum class Status : uint8_t { EXECUTING, DONE, REJECTED, FAILED };
enum class Source : uint8_t { SCHEDULE, COMMAND, BUTTON };
enum class Actor : uint8_t { NONE, OWNER, HELPER, ASSISTANT };
enum class Changed : uint8_t { NONE, LIMITS, SCHEDULE };
enum class EventType : uint8_t { DISPENSED, SKIPPED, FAILED, FOOD_LOW, CONFIG_CHANGED };

// Everything below is stored in flash as raw bytes: change STATE_VERSION with the layout.
constexpr uint32_t STATE_MAGIC = 0x41495041;  // "AIPA"
constexpr uint32_t STATE_VERSION = 1;

struct Entry {
  char id[33];
  uint16_t minutes;  // local time of day
  uint16_t amount_g;
  int64_t handled_ts;  // scheduled time of the last run or skip, 0 = never
};

struct Record {
  int64_t ts;
  uint16_t amount_g;  // 0 = free slot
  char entry_id[33];
};

struct CommandSlot {
  char id[65];  // empty = free slot
  uint32_t order;
  int64_t expires_at;  // as sent by the gateway
  int64_t stored_ts;   // device time of storing, moved with clock jumps
  uint32_t hold_s;     // real seconds the id is kept at least
  int64_t at;          // 0 = clock was unset
  Status status;
  Reason reason;
  int32_t dispensed_g;  // -1 = unknown
  bool has_dispensed;
};

struct InFlight {
  bool active;
  Source source;
  Actor actor;
  uint16_t amount_g;
  char entry_id[33];
  char command_id[65];
};

struct State {
  uint32_t magic;
  uint32_t version;
  char device_id[65];
  uint16_t step_g;  // calibration, 0 = the configured default
  bool limits_set;
  uint16_t portion_max_g;
  uint16_t daily_max_g;
  bool schedule_set;
  char timezone[65];
  int64_t schedule_stored_at;
  uint8_t entry_count;
  Entry entries[MAX_ENTRIES];
  Record records[MAX_RECORDS];
  CommandSlot commands[COMMAND_SLOTS];
  uint32_t command_order;
  InFlight inflight;
  uint32_t event_head;  // oldest unacknowledged seq
  uint32_t event_next;  // seq of the next event, starts at 1
  uint32_t events_dropped;
  bool jammed;
  bool food_low;
};

struct EventRecord {
  uint32_t seq;
  int64_t at;  // 0 = clock was unset
  EventType type;
  Source source;
  Reason reason;
  Actor actor;
  Changed changed;
  int32_t amount_g;  // -1 = unknown
  char entry_id[33];
  char command_id[65];
};

class Port {
 public:
  virtual ~Port() = default;
  // Monotonic milliseconds since boot. Never jumps.
  virtual uint64_t mono_ms() = 0;
  // UTC seconds, 0 while the clock is unset.
  virtual int64_t wall_s() = 0;
  // Publish on aipap/v0/{device_id}/{suffix} with QoS 1.
  virtual void publish(const char *suffix, const std::string &payload, bool retain) = 0;
  // Storage must be durable when a save returns true.
  virtual bool load_state(State &state) = 0;
  virtual bool save_state(const State &state) = 0;
  virtual bool load_event(size_t slot, EventRecord &event) = 0;
  virtual bool save_event(size_t slot, const EventRecord &event) = 0;
  virtual void motor(bool on) = 0;
  // True if a timer outside the main loop has stopped the motor since the last motor(true):
  // the loop was blocked and pulses may be lost.
  virtual bool motor_cut_off() = 0;
};

struct Config {
  std::string device_id;
  std::string manufacturer;
  std::string model;
  std::string firmware_name;
  std::string firmware_version;
  uint16_t step_g{5};  // grams for one pulse of the dispense sensor
  uint16_t ceiling_portion_g{60};
  uint16_t ceiling_daily_g{200};
  uint8_t schedule_max_entries{8};
  uint16_t button_portion_g{10};
  uint32_t pulse_timeout_ms{5000};
};

class Feeder {
 public:
  Feeder(Port &port, Config config) : port_(port), config_(std::move(config)) {}

  void begin();  // load stored state, stop the motor
  void tick();   // call several times a second
  void on_command(const std::string &payload);
  void on_event_ack(const std::string &payload);
  void on_connected();
  void on_disconnected() { this->connected_ = false; }
  void on_pulse();  // the dispense sensor saw one step of food
  // Actions that need a person at the device.
  bool button_feed();
  void clear_fault();
  bool set_step_g(uint16_t step_g);
  void set_food_low(bool low);

  uint16_t step_g() const { return this->state_.step_g != 0 ? this->state_.step_g : this->config_.step_g; }
  bool dispensing() const { return this->state_.inflight.active && !this->recover_pending_; }
  const State &state() const { return this->state_; }

 protected:
  bool sync_clock_(int64_t &now);
  void drop_future_times_(int64_t now);
  void recover_();
  void settle_();
  bool persist_() { return this->port_.save_state(this->state_); }

  uint32_t used_g_(int64_t now, const char *scheduled_entry) const;
  Reason feed_check_(int64_t now, uint32_t amount_g, const char *scheduled_entry, uint16_t &rounded) const;
  Reason start_dispense_(int64_t now, Source source, uint16_t amount_g, const char *entry_id, const char *command_id,
                         Actor actor);
  void finish_dispense_(Reason failure);
  void run_schedule_(int64_t now);

  CommandSlot *find_command_(const char *id);
  CommandSlot *free_command_slot_(int64_t now);
  void publish_reply_(const CommandSlot &slot);

  void push_event_(EventRecord &event, int64_t now);
  void pump_events_();

  void publish_description_();
  void publish_state_();

  Port &port_;
  Config config_;
  State state_{};
  bool recover_pending_{false};
  bool connected_{false};
  bool clock_based_{false};
  int64_t base_wall_{0};
  uint64_t base_mono_{0};
  uint32_t pulses_{0};
  uint32_t pulses_target_{0};
  uint16_t dispense_step_g_{0};
  uint64_t last_pulse_ms_{0};
  uint64_t event_sent_ms_{0};
  bool event_sent_{false};
  uint32_t published_used_g_{0};
  bool published_clock_ok_{false};
  bool waited_busy_[MAX_ENTRIES]{};
};

// "2026-12-22T09:00:00Z" and back.
bool parse_timestamp(const char *text, int64_t &out);
std::string format_timestamp(int64_t utc);
// 8 to 64 characters of A-Z a-z 0-9 _ -
bool valid_id(const char *text);

}  // namespace esphome::aipap

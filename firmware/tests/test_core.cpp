// Tests of the feeder logic on Linux, without ESPHome or hardware. Run with firmware/tests/run.sh.
// Usage: test_core <repository root> <file for published messages>

#include <ArduinoJson.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <vector>

#include "core.h"

using namespace esphome::aipap;

static int failures = 0;
#define CHECK(condition) \
  do { \
    if (!(condition)) { \
      std::printf("  FAIL %s:%d: %s\n", __FILE__, __LINE__, #condition); \
      failures++; \
    } \
  } while (0)
#define CHECK_EQ(a, b) \
  do { \
    const std::string left = text_of(a), right = text_of(b); \
    if (left != right) { \
      std::printf("  FAIL %s:%d: %s is %s, expected %s\n", __FILE__, __LINE__, #a, left.c_str(), right.c_str()); \
      failures++; \
    } \
  } while (0)

static std::string text_of(const std::string &value) { return value; }
static std::string text_of(const char *value) { return value; }
static std::string text_of(int value) { return std::to_string(value); }
static std::string text_of(unsigned value) { return std::to_string(value); }
static std::string text_of(unsigned long value) { return std::to_string(value); }

static const char *const DEVICE = "dev_7Qm2Xk9Lp4Ra";
static std::ofstream message_log;
static std::string repository;

static int64_t at(const char *text) {
  int64_t out = 0;
  if (!parse_timestamp(text, out)) {
    std::printf("bad timestamp %s\n", text);
    std::exit(1);
  }
  return out;
}

struct Message {
  std::string topic;
  std::string payload;
};

// Flash, clock, broker, and motor of one device. It outlives a Feeder, which is a reboot.
struct FakePort : Port {
  uint64_t mono{1000};
  int64_t wall{at("2026-12-22T09:00:00Z")};
  uint32_t mono_rest{0};
  bool motor_on{false};
  int motor_starts{0};
  bool storage_fails{false};
  bool cut{false};
  std::vector<uint8_t> state;
  std::map<size_t, EventRecord> events;
  std::vector<Message> messages;

  uint64_t mono_ms() override { return mono; }
  int64_t wall_s() override { return wall; }
  void publish(const char *suffix, const std::string &payload, bool) override {
    messages.push_back({suffix, payload});
    message_log << "{\"topic\":\"" << suffix << "\",\"payload\":" << payload << "}\n";
  }
  bool load_state(State &out) override {
    if (state.size() != sizeof(State))
      return false;
    std::memcpy(static_cast<void *>(&out), state.data(), sizeof(State));
    return true;
  }
  bool save_state(const State &in) override {
    if (storage_fails)
      return false;
    const auto *bytes = reinterpret_cast<const uint8_t *>(&in);
    state.assign(bytes, bytes + sizeof(State));
    return true;
  }
  bool load_event(size_t slot, EventRecord &out) override {
    if (!events.count(slot))
      return false;
    out = events[slot];
    return true;
  }
  bool save_event(size_t slot, const EventRecord &in) override {
    if (storage_fails)
      return false;
    events[slot] = in;
    return true;
  }
  void motor(bool on) override {
    if (on && !motor_on)
      motor_starts++;
    if (on)
      cut = false;
    motor_on = on;
  }
  bool motor_cut_off() override { return cut; }
  // The main loop was blocked and the safety timer stopped the motor.
  void block(int64_t seconds) {
    motor_on = false;
    cut = true;
    elapse(seconds);
  }

  // Real time passes: both clocks move.
  void elapse(int64_t seconds) {
    mono += static_cast<uint64_t>(seconds) * 1000;
    if (wall != 0)
      wall += seconds;
  }
};

static Config config() {
  Config c;
  c.device_id = DEVICE;
  c.manufacturer = "Example Maker";
  c.model = "Example Feeder";
  c.firmware_name = "aipap-esphome";
  c.firmware_version = "0.1.0";
  return c;
}

static JsonDocument parse(const std::string &text) {
  JsonDocument doc;
  if (deserializeJson(doc, text) != DeserializationError::Ok) {
    std::printf("bad JSON %s\n", text.c_str());
    std::exit(1);
  }
  return doc;
}

// The command a gateway would publish now.
static std::string command(FakePort &port, const std::string &id, const std::string &type, const std::string &params,
                           const std::string &actor = "{\"type\":\"owner\",\"id\":\"usr_example_owner\"}",
                           int64_t lifetime = 60, const std::string &extra = "") {
  const int64_t now = port.wall != 0 ? port.wall : at("2026-12-22T09:00:00Z");
  return "{\"aipap_version\":\"0.2\",\"device_id\":\"" + std::string(DEVICE) + "\",\"command_id\":\"" + id +
         "\",\"type\":\"" + type + "\",\"actor\":" + actor + ",\"issued_at\":\"" + format_timestamp(now) +
         "\",\"expires_at\":\"" + format_timestamp(now + lifetime) + "\",\"params\":" + params + extra + "}";
}

static std::string feed_params(int grams) { return "{\"amount_g\":" + std::to_string(grams) + "}"; }

// The last message on a topic, or an empty object.
static JsonDocument last(const FakePort &port, const std::string &topic) {
  for (auto it = port.messages.rbegin(); it != port.messages.rend(); ++it) {
    if (it->topic == topic)
      return parse(it->payload);
  }
  return parse("{}");
}

static std::string reason_of(const JsonDocument &reply) {
  if (reply["status"].isNull())
    return "no reply";
  return reply["reason"].isNull() ? reply["status"].as<std::string>() : reply["reason"].as<std::string>();
}

// Turn the motor until it stops.
static void run_motor(FakePort &port, Feeder &feeder) {
  for (int i = 0; port.motor_on && i < 1000; i++)
    feeder.on_pulse();
}

static std::string send(FakePort &port, Feeder &feeder, const std::string &payload) {
  const size_t before = port.messages.size();
  feeder.on_command(payload);
  run_motor(port, feeder);
  for (size_t i = port.messages.size(); i > before; i--) {
    if (port.messages[i - 1].topic == "reply")
      return reason_of(parse(port.messages[i - 1].payload));
  }
  return "no reply";
}

static int next_id = 0;
static std::string new_id() { return "cmd_test_" + std::to_string(100000 + next_id++); }

static std::string feed(FakePort &port, Feeder &feeder, int grams) {
  return send(port, feeder, command(port, new_id(), "feeder.feed", feed_params(grams)));
}

static std::string set_limits(FakePort &port, Feeder &feeder, int portion, int daily) {
  return send(port, feeder,
              command(port, new_id(), "feeder.set_limits",
                      "{\"portion_max_g\":" + std::to_string(portion) + ",\"daily_max_g\":" + std::to_string(daily) +
                          "}"));
}

static std::string set_schedule(FakePort &port, Feeder &feeder, const std::string &zone, const std::string &entries) {
  return send(port, feeder,
              command(port, new_id(), "feeder.set_schedule",
                      "{\"timezone\":\"" + zone + "\",\"entries\":[" + entries + "]}"));
}

static std::string entry(const std::string &id, const std::string &time, int grams) {
  return "{\"entry_id\":\"" + id + "\",\"time\":\"" + time + "\",\"amount_g\":" + std::to_string(grams) + "}";
}

static uint32_t used(const Feeder &feeder, FakePort &port) {
  uint32_t total = 0;
  for (const Record &record : feeder.state().records) {
    if (record.amount_g != 0 && port.wall - record.ts < 86400)
      total += record.amount_g;
  }
  return total;
}

static void step(FakePort &port, Feeder &feeder, int64_t seconds) {
  port.elapse(seconds);
  feeder.tick();
  run_motor(port, feeder);
}

// Step the clocks to a UTC time, ticking once a minute.
static void run_until(FakePort &port, Feeder &feeder, const char *until) {
  while (port.wall < at(until))
    step(port, feeder, std::min<int64_t>(60, at(until) - port.wall));
}

// The types (and reasons) of all events the device still holds, oldest first.
static std::vector<std::string> pending_events(const FakePort &port, const Feeder &feeder) {
  static const char *const TYPES[] = {"dispensed", "skipped", "failed", "food_low", "config"};
  std::vector<std::string> out;
  for (uint32_t seq = feeder.state().event_head; seq != feeder.state().event_next; seq++) {
    const EventRecord &event = port.events.at(seq % EVENT_SLOTS);
    std::string name = TYPES[static_cast<int>(event.type)];
    if (event.reason == Reason::MISSED)
      name += ":missed";
    if (event.reason == Reason::BUSY)
      name += ":busy";
    if (event.reason == Reason::DAILY_LIMIT)
      name += ":daily_limit";
    out.push_back(name);
  }
  return out;
}

static std::string joined(const std::vector<std::string> &items) {
  std::string out;
  for (const std::string &item : items)
    out += (out.empty() ? "" : ",") + item;
  return out;
}

static std::string ack(uint32_t seq) {
  return "{\"aipap_version\":\"0.2\",\"device_id\":\"" + std::string(DEVICE) + "\",\"seq\":" + std::to_string(seq) + "}";
}

// Publish and acknowledge everything queued, so every event type reaches the schema check.
static void drain(Feeder &feeder) {
  feeder.on_connected();
  while (feeder.state().event_head != feeder.state().event_next)
    feeder.on_event_ack(ack(feeder.state().event_head));
}

static void test_limits() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(feed(port, feeder, 20), "limits_unset");
  CHECK(!feeder.button_feed());
  CHECK_EQ(set_limits(port, feeder, 50, 40), "invalid");
  CHECK_EQ(set_limits(port, feeder, 4, 40), "invalid");
  CHECK_EQ(set_limits(port, feeder, 61, 120), "above_ceiling");
  CHECK_EQ(set_limits(port, feeder, 40, 201), "above_ceiling");
  CHECK_EQ(port.motor_starts, 0);
  CHECK_EQ(set_limits(port, feeder, 40, 100), "done");

  CHECK_EQ(feed(port, feeder, 41), "portion_limit");
  CHECK_EQ(feed(port, feeder, 4), "below_step");
  CHECK_EQ(port.motor_starts, 0);
  CHECK_EQ(feed(port, feeder, 38), "done");  // rounded down
  CHECK_EQ(last(port, "reply")["dispensed_g"].as<int>(), 35);
  CHECK_EQ(feed(port, feeder, 40), "done");
  CHECK_EQ(feed(port, feeder, 30), "daily_limit");  // 75 + 30
  CHECK_EQ(feed(port, feeder, 25), "done");         // exactly 100
  CHECK_EQ(feed(port, feeder, 5), "daily_limit");
  CHECK(!feeder.button_feed());

  port.elapse(86399);
  CHECK_EQ(feed(port, feeder, 5), "daily_limit");
  port.elapse(1);
  CHECK_EQ(feed(port, feeder, 40), "done");
}

static void test_button() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 7, 12), "done");
  CHECK(feeder.button_feed());  // min(10, 7) rounded down to 5
  run_motor(port, feeder);
  CHECK_EQ(used(feeder, port), 5u);
  CHECK(feeder.button_feed());
  run_motor(port, feeder);
  CHECK(!feeder.button_feed());
  CHECK_EQ(used(feeder, port), 10u);
}

static void test_replay_and_expiry() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 100), "done");

  const std::string once = command(port, "cmd_replay_0001", "feeder.feed", feed_params(20));
  CHECK_EQ(send(port, feeder, once), "done");
  CHECK_EQ(send(port, feeder, once), "done");
  CHECK_EQ(port.motor_starts, 1);
  Feeder rebooted(port, config());
  rebooted.begin();
  CHECK_EQ(send(port, rebooted, once), "done");
  CHECK_EQ(port.motor_starts, 1);
  CHECK_EQ(used(rebooted, port), 20u);

  // A repeat while the motor runs is ignored.
  const std::string slow = command(port, "cmd_replay_0002", "feeder.feed", feed_params(20));
  rebooted.on_command(slow);
  const size_t before = port.messages.size();
  rebooted.on_command(slow);
  CHECK_EQ(port.messages.size(), before);
  run_motor(port, rebooted);
  CHECK_EQ(port.motor_starts, 2);

  const std::string late = command(port, "cmd_expiry_0001", "feeder.feed", feed_params(20));
  port.elapse(60);
  CHECK_EQ(send(port, rebooted, late), "expired");
  CHECK_EQ(send(port, rebooted, command(port, new_id(), "feeder.feed", feed_params(20),
                                        "{\"type\":\"owner\",\"id\":\"usr_example_owner\"}", 601)),
           "expiry_too_far");
  CHECK_EQ(port.motor_starts, 2);
}

static void test_clock_unset() {
  FakePort port;
  port.wall = 0;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 100), "clock_unset");
  CHECK_EQ(feed(port, feeder, 20), "clock_unset");
  CHECK(!feeder.button_feed());
  CHECK_EQ(port.motor_starts, 0);
  feeder.on_connected();
  CHECK_EQ(last(port, "state")["clock"].as<std::string>(), "unset");
  port.wall = at("2026-12-22T09:00:00Z");
  feeder.tick();
  CHECK_EQ(last(port, "state")["clock"].as<std::string>(), "ok");
}

static void test_clock_jump_keeps_daily_limit() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 40), "done");
  CHECK_EQ(feed(port, feeder, 40), "done");

  port.wall += 3 * 86400;  // wrong NTP
  feeder.tick();
  CHECK_EQ(feed(port, feeder, 5), "daily_limit");
  step(port, feeder, 12 * 3600);
  CHECK_EQ(feed(port, feeder, 5), "daily_limit");

  // The wrong time is in the battery clock too: a reboot must not release the limit.
  Feeder rebooted(port, config());
  rebooted.begin();
  rebooted.tick();
  CHECK_EQ(feed(port, rebooted, 5), "daily_limit");

  port.wall -= 3 * 86400;  // corrected
  rebooted.tick();
  CHECK_EQ(feed(port, rebooted, 5), "daily_limit");
  step(port, rebooted, 12 * 3600 - 60);
  CHECK_EQ(feed(port, rebooted, 5), "daily_limit");
  step(port, rebooted, 60);  // 24 real hours after the dispense
  CHECK_EQ(feed(port, rebooted, 40), "done");

  // Small steps add up against the same baseline and are caught too.
  for (int i = 0; i < 24 * 900; i++) {
    port.wall += 4;
    step(port, rebooted, 0);
  }
  CHECK_EQ(feed(port, rebooted, 5), "daily_limit");
}

static void test_clock_jump_keeps_command_ids() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  const std::string first = command(port, "cmd_jump_000001", "feeder.feed", feed_params(10));
  CHECK_EQ(send(port, feeder, first), "done");
  port.wall += 3600;
  feeder.tick();
  for (int i = 0; i < 45; i++)
    feed(port, feeder, 4);  // below_step, each takes an id
  port.wall -= 3600;
  feeder.tick();
  CHECK_EQ(send(port, feeder, first), "done");  // still the stored reply
  CHECK_EQ(used(feeder, port), 10u);
}

static void test_busy() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");

  // Busy while dispensing is stored: the repeat gets the same answer and feeds nothing.
  feeder.on_command(command(port, new_id(), "feeder.feed", feed_params(20)));
  CHECK(port.motor_on);
  const std::string second = command(port, "cmd_busy_000001", "feeder.feed", feed_params(20));
  feeder.on_command(second);
  CHECK_EQ(reason_of(last(port, "reply")), "busy");
  run_motor(port, feeder);
  CHECK_EQ(send(port, feeder, second), "busy");
  CHECK_EQ(port.motor_starts, 1);

  // Busy because the command memory is full is not stored: the repeat works once there is room.
  port.elapse(3600);
  for (int i = 0; i < static_cast<int>(COMMAND_SLOTS); i++)
    feed(port, feeder, 4);
  const std::string waiting =
      command(port, "cmd_busy_000002", "feeder.feed", feed_params(20),
              "{\"type\":\"owner\",\"id\":\"usr_example_owner\"}", 600);
  CHECK_EQ(send(port, feeder, waiting), "busy");
  CHECK_EQ(port.motor_starts, 1);
  port.elapse(61);
  CHECK_EQ(send(port, feeder, waiting), "done");
  CHECK_EQ(port.motor_starts, 2);
}

static void test_actors_and_fields() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  const std::string helper = "{\"type\":\"helper\",\"id\":\"usr_example_helper\",\"grant_id\":\"grt_example_01\"}";
  const std::string assistant = "{\"type\":\"assistant\",\"id\":\"agt_example_01\"}";
  const std::string confirmed = ",\"confirmed_by\":{\"type\":\"owner\",\"id\":\"usr_example_owner\"}";
  const std::string limits = "{\"portion_max_g\":50,\"daily_max_g\":150}";

  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.set_limits", limits, helper)), "not_allowed");
  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.set_limits", limits, assistant, 60, confirmed)),
           "not_allowed");
  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.feed", feed_params(10), assistant)), "not_allowed");
  CHECK_EQ(feeder.state().portion_max_g, 40);
  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.feed", feed_params(10), assistant, 60, confirmed)),
           "done");
  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.feed", feed_params(10), helper)), "done");

  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.open", "{}")), "unsupported");
  std::string next_major = command(port, new_id(), "feeder.feed", feed_params(10));
  next_major.replace(next_major.find("0.2"), 3, "1.0");
  CHECK_EQ(send(port, feeder, next_major), "unsupported");

  for (const char *params : {"{}", "{\"amount_g\":0}", "{\"amount_g\":-5}", "{\"amount_g\":10.5}",
                             "{\"amount_g\":\"10\"}", "{\"amount_g\":true}", "{\"amount_g\":65546}",
                             "{\"amount_g\":10,\"force\":true}"}) {
    CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.feed", params)), "invalid");
  }
  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.feed", feed_params(10),
                                      "{\"type\":\"owner\",\"id\":\"usr_example_owner\"}", 60, ",\"force\":true")),
           "invalid");
  CHECK_EQ(send(port, feeder, command(port, new_id(), "feeder.feed", feed_params(10),
                                      "{\"type\":\"helper\",\"id\":\"usr_example_helper\"}")),
           "invalid");
  for (const char *zone : {"Europe/Paris", "CET-1CEST", ""}) {
    CHECK_EQ(set_schedule(port, feeder, zone, ""), "invalid");
  }

  const size_t before = port.messages.size();
  std::string other = command(port, new_id(), "feeder.feed", feed_params(10));
  other.replace(other.find(DEVICE), std::strlen(DEVICE), "dev_someoneElse1");
  feeder.on_command(other);
  feeder.on_command("not json");
  feeder.on_command(command(port, "short", "feeder.feed", feed_params(10)));
  feeder.on_command(command(port, new_id(), "feeder.feed", feed_params(10)) + std::string(MAX_PAYLOAD, ' '));
  CHECK_EQ(port.messages.size(), before);
  CHECK_EQ(port.motor_starts, 2);
}

// The example commands of the repository against the state of examples/planned/devices/state.json.
static void test_repository_examples() {
  auto read = [](const std::string &name) {
    std::ifstream file(repository + "/examples/planned/devices/" + name);
    std::stringstream out;
    out << file.rdbuf();
    CHECK(!out.str().empty());
    return out.str();
  };
  const std::pair<const char *, const char *> cases[] = {
      {"command-feed.json", "done"},
      {"command-feed-assistant.json", "done"},
      {"command-feed-helper.json", "done"},
      {"invalid/feed-over-portion.json", "portion_limit"},
      {"invalid/feed-over-daily.json", "daily_limit"},
      {"invalid/feed-expired.json", "expired"},
      {"invalid/feed-zero-grams.json", "invalid"},
      {"invalid/command-without-expiry.json", "invalid"},
      {"invalid/assistant-set-limits.json", "not_allowed"},
      {"invalid/assistant-without-confirmation.json", "not_allowed"},
      {"invalid/helper-without-grant.json", "invalid"},
  };
  for (const auto &item : cases) {
    FakePort port;
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 120), "done");
    port.wall -= 86400 - 3600;
    for (int grams : {40, 40, 10})
      CHECK_EQ(feed(port, feeder, grams), "done");
    port.elapse(86400 - 3600);
    port.elapse(at("2026-12-22T09:00:05Z") - port.wall);
    const std::string reply = send(port, feeder, read(item.first));
    if (reply != item.second)
      std::printf("  %s\n", item.first);
    CHECK_EQ(reply, item.second);
  }
  for (const char *name : {"command-set-limits.json", "command-set-schedule.json"}) {
    FakePort port;
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 120), "done");
    port.wall = at("2026-12-22T09:00:05Z");
    CHECK_EQ(send(port, feeder, read(name)), "done");
  }
}

static std::vector<uint32_t> published_seqs(const FakePort &port) {
  std::vector<uint32_t> out;
  for (const Message &message : port.messages) {
    if (message.topic == "event")
      out.push_back(parse(message.payload)["seq"].as<uint32_t>());
  }
  return out;
}

static void test_event_queue() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");  // seq 1: config.changed
  CHECK_EQ(feed(port, feeder, 10), "done");             // seq 2
  CHECK_EQ(feed(port, feeder, 10), "done");             // seq 3
  CHECK(published_seqs(port).empty());                  // offline

  Feeder rebooted(port, config());
  rebooted.begin();
  rebooted.on_connected();
  CHECK_EQ(published_seqs(port).size(), 1u);  // only the oldest, then wait
  rebooted.tick();
  CHECK_EQ(published_seqs(port).size(), 1u);
  step(port, rebooted, 60);
  CHECK_EQ(published_seqs(port).size(), 2u);  // sent again
  rebooted.on_disconnected();
  rebooted.on_connected();
  CHECK_EQ(published_seqs(port).size(), 3u);
  rebooted.on_event_ack(ack(3));  // not the one we wait for
  CHECK_EQ(published_seqs(port).size(), 3u);
  for (uint32_t seq = 1; seq <= 3; seq++) {
    rebooted.on_event_ack(ack(seq));
    rebooted.on_event_ack(ack(seq));  // a repeated acknowledgement changes nothing
  }
  const std::vector<uint32_t> seqs = published_seqs(port);
  CHECK(seqs == (std::vector<uint32_t>{1, 1, 1, 2, 3}));
  CHECK_EQ(last(port, "state")["events_pending"].as<int>(), 0);
  CHECK_EQ(feed(port, rebooted, 10), "done");
  CHECK_EQ(published_seqs(port).back(), 4u);  // never reused
}

static void test_queue_overflow_keeps_schedule() {
  FakePort port;
  port.wall = at("2026-12-22T06:00:00Z");
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("breakfast", "08:00", 30)), "done");
  for (int i = 0; i < 150; i++) {
    feeder.set_food_low(true);
    feeder.set_food_low(false);
  }
  CHECK_EQ(feeder.state().event_next - feeder.state().event_head, static_cast<uint32_t>(EVENT_SLOTS));
  CHECK_EQ(feeder.state().events_dropped, 152u - static_cast<uint32_t>(EVENT_SLOTS));
  run_until(port, feeder, "2026-12-22T08:01:00Z");
  CHECK_EQ(port.motor_starts, 1);
  feeder.on_connected();
  CHECK_EQ(published_seqs(port).front(), feeder.state().event_head);
  drain(feeder);
}

static void test_schedule() {
  FakePort port;
  port.wall = at("2026-12-22T09:00:00Z");
  Feeder feeder(port, config());
  feeder.begin();
  const std::string meals = entry("breakfast", "08:00", 30) + "," + entry("dinner", "19:00", 30);
  CHECK_EQ(set_schedule(port, feeder, "UTC0", meals), "limits_unset");
  CHECK_EQ(set_limits(port, feeder, 40, 60), "done");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("a", "08:00", 30) + "," + entry("a", "09:00", 30)),
           "schedule_invalid");
  std::string nine;
  for (int i = 0; i < 9; i++)
    nine += (i ? "," : "") + entry("e" + std::to_string(i), "08:00", 5);
  CHECK_EQ(set_schedule(port, feeder, "UTC0", nine), "schedule_invalid");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("a", "08:00", 45)), "portion_limit");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("a", "08:00", 4)), "below_step");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", meals + "," + entry("night", "23:00", 30)), "daily_limit");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", meals), "done");

  // Breakfast passed before the schedule was stored.
  run_until(port, feeder, "2026-12-22T18:59:00Z");
  CHECK_EQ(port.motor_starts, 0);
  run_until(port, feeder, "2026-12-22T19:05:00Z");
  CHECK_EQ(port.motor_starts, 1);

  // A full day fits the limit although dinner and breakfast of yesterday are within 24 hours.
  run_until(port, feeder, "2026-12-23T19:05:00Z");
  CHECK_EQ(port.motor_starts, 3);
  run_until(port, feeder, "2026-12-24T19:05:00Z");
  CHECK_EQ(port.motor_starts, 5);

  // Sending the schedule again does not repeat a meal of today.
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("dinner", "19:30", 30)), "done");
  run_until(port, feeder, "2026-12-24T20:00:00Z");
  CHECK_EQ(port.motor_starts, 5);
  CHECK_EQ(set_schedule(port, feeder, "UTC0", ""), "done");
  run_until(port, feeder, "2026-12-26T00:00:00Z");
  CHECK_EQ(port.motor_starts, 5);
}

static void test_schedule_outage_and_limits() {
  FakePort port;
  port.wall = at("2026-12-22T06:00:00Z");
  {
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 60), "done");
    CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("breakfast", "08:00", 30)), "done");
  }
  // Ten minutes late still runs.
  port.elapse(at("2026-12-22T08:10:00Z") - port.wall);
  Feeder late(port, config());
  late.begin();
  step(port, late, 0);
  CHECK_EQ(port.motor_starts, 1);
  // Off for three days: one missed event, no catching up.
  port.elapse(at("2026-12-25T12:00:00Z") - port.wall);
  Feeder after(port, config());
  after.begin();
  step(port, after, 0);
  step(port, after, 60);
  CHECK_EQ(port.motor_starts, 1);
  CHECK_EQ(joined(pending_events(port, after)), "config,config,dispensed,skipped:missed");

  // Food given by hand counts, so the scheduled meal is skipped, not reduced.
  port.elapse(at("2026-12-26T06:00:00Z") - port.wall);
  CHECK_EQ(feed(port, after, 40), "done");
  run_until(port, after, "2026-12-26T08:30:00Z");
  CHECK_EQ(port.motor_starts, 2);
  CHECK_EQ(pending_events(port, after).back(), "skipped:daily_limit");
  drain(after);
}

static void test_schedule_waits_while_busy() {
  FakePort port;
  port.wall = at("2026-12-22T06:00:00Z");
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("one", "08:00", 30) + "," + entry("two", "08:00", 30)), "done");
  port.elapse(at("2026-12-22T08:00:00Z") - port.wall);
  feeder.tick();
  CHECK_EQ(port.motor_starts, 1);
  feeder.tick();
  CHECK_EQ(port.motor_starts, 1);
  run_motor(port, feeder);
  feeder.tick();
  CHECK_EQ(port.motor_starts, 2);
}

// A clock correction around midnight must not move the last run into another date and repeat it.
static void test_schedule_clock_correction_at_midnight() {
  for (const char *time : {"00:00", "23:59"}) {
    for (int correction : {-30, 90, -3600 * 16, 3600 * 16}) {
      FakePort port;
      port.wall = at("2026-12-22T12:00:00Z");
      Feeder feeder(port, config());
      feeder.begin();
      CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
      CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("night", time, 10)), "done");
      while (port.motor_starts == 0)
        step(port, feeder, 1800 - port.wall % 1800 > 60 ? 60 : 1);
      port.wall += correction;
      step(port, feeder, 1);
      step(port, feeder, 60);
      CHECK_EQ(port.motor_starts, 1);
      CHECK_EQ(pending_events(port, feeder).back(), "dispensed");
    }
  }
}

// The clock was ahead, and the right time first appears after a restart.
static void test_restart_after_clock_was_ahead() {
  for (int days : {2, 400}) {
    // The restart comes after or before today's meal time.
    for (const char *restart : {"2026-12-22T09:00:00Z", "2026-12-22T07:00:00Z"}) {
      FakePort port;
      port.wall = at("2026-12-22T06:00:00Z") + days * 86400;
      Feeder feeder(port, config());
      feeder.begin();
      CHECK_EQ(set_limits(port, feeder, 40, 60), "done");
      CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("breakfast", "08:00", 30)), "done");
      while (port.motor_starts == 0)
        step(port, feeder, 60);

      port.wall = at(restart);
      Feeder rebooted(port, config());
      rebooted.begin();
      step(port, rebooted, 0);
      CHECK_EQ(port.motor_starts, 1);
      // Today's meal is served only if its time is still to come.
      int expected = port.wall < at("2026-12-22T08:00:00Z") ? 2 : 1;
      run_until(port, rebooted, "2026-12-22T23:00:00Z");
      CHECK_EQ(port.motor_starts, expected);
      for (int day = 23; day <= 27; day++) {
        run_until(port, rebooted, ("2026-12-" + std::to_string(day) + "T23:00:00Z").c_str());
        CHECK_EQ(port.motor_starts, ++expected);
      }
      CHECK_EQ(pending_events(port, rebooted).back(), "dispensed");
    }

    // The daily limit is held for 24 hours from the restart, no less and no more.
    FakePort port;
    const int64_t real = port.wall;
    port.wall = real + days * 86400;
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 80), "done");
    CHECK_EQ(feed(port, feeder, 40), "done");
    port.elapse(2 * 86400);
    CHECK_EQ(feed(port, feeder, 20), "done");  // takes the slot of the first one
    CHECK_EQ(feed(port, feeder, 40), "done");
    port.elapse(2 * 86400);
    CHECK_EQ(feed(port, feeder, 40), "done");  // the 40 g of two days before is over

    port.wall = real + 3600;
    Feeder rebooted(port, config());
    rebooted.begin();
    rebooted.tick();
    CHECK_EQ(used(rebooted, port), 40u);
    CHECK_EQ(feed(port, rebooted, 40), "done");
    CHECK_EQ(feed(port, rebooted, 5), "daily_limit");
    port.elapse(86399);
    CHECK_EQ(feed(port, rebooted, 5), "daily_limit");
    port.elapse(1);
    CHECK_EQ(feed(port, rebooted, 40), "done");
    CHECK_EQ(feed(port, rebooted, 40), "done");
  }
}

// Ids stored while the clock was ahead must not fill every slot until that date.
static void test_restart_after_clock_was_ahead_frees_command_slots() {
  FakePort port;
  const int64_t real = port.wall;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  for (int i = 0; i < 45; i++) {
    // The gateway has the right time, the device is 400 days ahead.
    port.wall = real;
    const std::string payload = command(port, new_id(), "feeder.feed", feed_params(10));
    port.wall = real + 400 * 86400;
    send(port, feeder, payload);
  }

  port.wall = real + 3600;
  Feeder rebooted(port, config());
  rebooted.begin();
  rebooted.tick();
  CHECK_EQ(feed(port, rebooted, 10), "done");
}

// A few seconds, or anything up to an hour, around midnight and through a restart.
static void test_restart_with_small_correction_at_midnight() {
  for (const char *time : {"00:00", "23:59"}) {
    for (int correction : {-3500, -30, -5, 5, 90}) {
      FakePort port;
      port.wall = at("2026-12-22T12:00:00Z");
      Feeder feeder(port, config());
      feeder.begin();
      CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
      CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("night", time, 10)), "done");
      while (port.motor_starts == 0)
        step(port, feeder, 1800 - port.wall % 1800 > 60 ? 60 : 1);
      port.wall += correction;
      Feeder rebooted(port, config());
      rebooted.begin();
      step(port, rebooted, 0);
      step(port, rebooted, 60);
      run_until(port, rebooted, "2026-12-23T12:00:00Z");
      CHECK_EQ(port.motor_starts, 1);
      CHECK_EQ(pending_events(port, rebooted).back(), "dispensed");
      run_until(port, rebooted, "2026-12-24T12:00:00Z");
      CHECK_EQ(port.motor_starts, 2);
    }
  }
}

static void test_daylight_saving() {
  const char *zone = "CET-1CEST,M3.5.0,M10.5.0/3";
  PosixTz tz;
  CHECK(tz.parse(zone));
  const int64_t day = 86400;
  // 2027-03-28 02:30 does not exist: run right after the gap, at 01:00 UTC.
  CHECK_EQ(format_timestamp(tz.to_utc(days_from_civil(2027, 3, 28) * day + 9000)), "2027-03-28T01:00:00Z");
  // 2027-10-31 02:30 happens twice: the first time only.
  CHECK_EQ(format_timestamp(tz.to_utc(days_from_civil(2027, 10, 31) * day + 9000)), "2027-10-31T00:30:00Z");
  CHECK_EQ(format_timestamp(tz.to_utc(days_from_civil(2027, 7, 1) * day + 8 * 3600)), "2027-07-01T06:00:00Z");
  CHECK_EQ(format_timestamp(tz.to_utc(days_from_civil(2027, 1, 1) * day + 8 * 3600)), "2027-01-01T07:00:00Z");
  PosixTz south;
  CHECK(south.parse("AEST-10AEDT,M10.1.0,M4.1.0/3"));
  CHECK_EQ(south.offset_at(at("2027-01-15T00:00:00Z")), 11 * 3600);
  CHECK_EQ(south.offset_at(at("2027-07-15T00:00:00Z")), 10 * 3600);
  PosixTz named;
  CHECK(named.parse("<+0545>-5:45"));
  CHECK_EQ(named.std_off, 20700);

  for (const char *date : {"2027-03-27", "2027-10-30"}) {
    FakePort port;
    port.wall = at((std::string(date) + "T12:00:00Z").c_str());
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
    CHECK_EQ(set_schedule(port, feeder, zone, entry("night", "02:30", 10)), "done");
    const int64_t end = port.wall + 24 * 3600;
    while (port.wall < end)
      step(port, feeder, 60);
    CHECK_EQ(port.motor_starts, 1);
  }
}

static void test_jam() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  feeder.on_connected();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  feeder.on_command(command(port, "cmd_jam_0000001", "feeder.feed", feed_params(20)));
  feeder.on_pulse();
  port.mono += 4999;
  feeder.tick();
  CHECK(port.motor_on);
  port.mono += 1;
  feeder.tick();
  CHECK(!port.motor_on);
  JsonDocument reply = last(port, "reply");
  CHECK_EQ(reason_of(reply), "jam");
  CHECK_EQ(reply["status"].as<std::string>(), "failed");
  CHECK_EQ(reply["dispensed_g"].as<int>(), 5);
  CHECK_EQ(used(feeder, port), 20u);  // the full request counts
  CHECK_EQ(last(port, "state")["feeder"]["fault"].as<std::string>(), "jam");
  CHECK_EQ(feed(port, feeder, 20), "fault");
  CHECK(!feeder.button_feed());
  feeder.clear_fault();
  CHECK_EQ(feed(port, feeder, 20), "done");
  drain(feeder);
}

static void test_power_loss_while_dispensing() {
  FakePort port;
  const std::string running = command(port, "cmd_power_00001", "feeder.feed", feed_params(20));
  {
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
    feeder.on_command(running);
    CHECK(port.motor_on);
  }
  Feeder rebooted(port, config());
  rebooted.begin();
  CHECK(!port.motor_on);
  rebooted.tick();
  CHECK_EQ(send(port, rebooted, running), "interrupted");
  CHECK(last(port, "reply")["dispensed_g"].isNull());
  CHECK_EQ(port.motor_starts, 1);
  CHECK_EQ(pending_events(port, rebooted).back(), "failed");
  CHECK_EQ(used(rebooted, port), 20u);
  drain(rebooted);
}

static int count_events(const FakePort &port, const char *type) {
  int count = 0;
  for (const Message &message : port.messages) {
    if (message.topic == "event" && parse(message.payload)["type"].as<std::string>() == type)
      count++;
  }
  return count;
}

static void test_motor_cut_off() {
  // A command, noticed first by a late pulse or first by the tick.
  for (bool pulse_first : {true, false}) {
    FakePort port;
    Feeder feeder(port, config());
    feeder.begin();
    CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
    const std::string running = command(port, "cmd_cutoff_0001", "feeder.feed", feed_params(20));
    feeder.on_command(running);
    feeder.on_pulse();
    port.block(30);  // longer than the jam timeout
    if (pulse_first)
      feeder.on_pulse();
    feeder.tick();
    CHECK(!port.motor_on);
    JsonDocument reply = last(port, "reply");
    CHECK_EQ(reason_of(reply), "interrupted");
    CHECK_EQ(reply["status"].as<std::string>(), "failed");
    CHECK(reply["dispensed_g"].isNull());
    CHECK(!feeder.state().jammed);
    CHECK_EQ(used(feeder, port), 20u);
    drain(feeder);
    CHECK_EQ(count_events(port, "feeder.failed"), 1);
    CHECK(last(port, "state")["feeder"]["fault"].isNull());
    CHECK_EQ(send(port, feeder, running), "interrupted");
    CHECK_EQ(port.motor_starts, 1);
    CHECK_EQ(feed(port, feeder, 20), "done");
  }

  // A scheduled meal.
  FakePort port;
  port.wall = at("2026-12-22T06:00:00Z");
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  CHECK_EQ(set_schedule(port, feeder, "UTC0", entry("breakfast", "08:00", 30)), "done");
  port.elapse(at("2026-12-22T08:00:00Z") - port.wall);
  feeder.tick();
  CHECK(port.motor_on);
  port.block(30);
  for (int i = 0; i < 20; i++)
    step(port, feeder, 60);
  CHECK(!port.motor_on);
  CHECK_EQ(port.motor_starts, 1);
  CHECK(!feeder.state().jammed);
  CHECK_EQ(used(feeder, port), 30u);
  CHECK_EQ(joined(pending_events(port, feeder)), "config,config,failed");
  drain(feeder);
  CHECK_EQ(last(port, "event")["data"]["reason"].as<std::string>(), "interrupted");
  CHECK(last(port, "event")["data"]["dispensed_g"].isNull());
}

static void test_storage_and_pairing() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  port.storage_fails = true;
  CHECK_EQ(feed(port, feeder, 20), "busy");  // nothing moves if the id cannot be stored
  CHECK(!feeder.button_feed());
  CHECK_EQ(port.motor_starts, 0);
  port.storage_fails = false;

  Config paired_again = config();
  paired_again.device_id = "dev_newPairing01";
  Feeder fresh(port, paired_again);
  fresh.begin();
  CHECK(!fresh.state().limits_set);
  CHECK_EQ(fresh.state().event_next, 1u);
}

static void test_calibration() {
  FakePort port;
  Feeder feeder(port, config());
  feeder.begin();
  feeder.on_connected();
  CHECK_EQ(set_limits(port, feeder, 40, 200), "done");
  CHECK(!feeder.set_step_g(0));
  CHECK(!feeder.set_step_g(61));
  CHECK(feeder.set_step_g(7));
  CHECK_EQ(last(port, "description")["capabilities"]["feeder"]["step_g"].as<int>(), 7);
  CHECK_EQ(feed(port, feeder, 20), "done");
  CHECK_EQ(last(port, "reply")["dispensed_g"].as<int>(), 14);
}

int main(int argc, char **argv) {
  if (argc != 3) {
    std::printf("usage: test_core <repository root> <message log>\n");
    return 2;
  }
  repository = argv[1];
  message_log.open(argv[2]);
  const std::pair<const char *, void (*)()> tests[] = {
      {"limits", test_limits},
      {"button", test_button},
      {"replay and expiry", test_replay_and_expiry},
      {"clock unset", test_clock_unset},
      {"clock jump keeps the daily limit", test_clock_jump_keeps_daily_limit},
      {"clock jump keeps command ids", test_clock_jump_keeps_command_ids},
      {"busy", test_busy},
      {"actors and fields", test_actors_and_fields},
      {"repository examples", test_repository_examples},
      {"event queue", test_event_queue},
      {"full queue keeps the schedule", test_queue_overflow_keeps_schedule},
      {"schedule", test_schedule},
      {"schedule after an outage", test_schedule_outage_and_limits},
      {"schedule waits while busy", test_schedule_waits_while_busy},
      {"clock correction at midnight", test_schedule_clock_correction_at_midnight},
      {"restart after the clock was ahead", test_restart_after_clock_was_ahead},
      {"restart after the clock was ahead frees command slots", test_restart_after_clock_was_ahead_frees_command_slots},
      {"restart with a small correction at midnight", test_restart_with_small_correction_at_midnight},
      {"daylight saving", test_daylight_saving},
      {"jam", test_jam},
      {"motor cut off while the loop is blocked", test_motor_cut_off},
      {"power loss while dispensing", test_power_loss_while_dispensing},
      {"storage and pairing", test_storage_and_pairing},
      {"calibration", test_calibration},
  };
  for (const auto &test : tests) {
    const int before = failures;
    test.second();
    std::printf("%s %s\n", failures == before ? "ok  " : "FAIL", test.first);
  }
  std::printf("%d failures\n", failures);
  return failures == 0 ? 0 : 1;
}

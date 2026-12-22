#include "aipap.h"

#include <algorithm>
#include <cstring>

#include "esphome/core/defines.h"
#include "esphome/core/hal.h"
#include "esphome/core/helpers.h"
#include "esphome/core/log.h"
#ifdef USE_MQTT
#include "esphome/components/mqtt/mqtt_client.h"
#endif

namespace esphome::aipap {

static const char *const TAG = "aipap";
static constexpr uint32_t TICK_MS = 100;
#ifdef USE_ESP32
// The longest the motor turns without the main loop.
static constexpr uint64_t CUT_OFF_US = 1000000;
#endif

void AipapComponent::setup() {
  const uint32_t key = fnv1_hash("aipap");
#ifdef USE_HOST
  for (size_t i = 0; i < STATE_PIECES; i++)
    this->state_pref_[i] = global_preferences->make_preference<Piece>(key + i, true);
  static_assert(sizeof(EventRecord) <= 255, "an event must fit one host preference");
  const uint32_t events_key = key + STATE_PIECES;
#else
  this->state_pref_ = global_preferences->make_preference<State>(key, true);
  const uint32_t events_key = key + 1;
#endif
  for (size_t i = 0; i < EVENT_SLOTS; i++)
    this->event_pref_[i] = global_preferences->make_preference<EventRecord>(events_key + i, true);

#ifdef USE_ESP32
  esp_timer_create_args_t timer{};
  timer.callback = &AipapComponent::cut_motor_;
  timer.arg = this;
  timer.name = "aipap_cut";
  if (esp_timer_create(&timer, &this->cut_timer_) != ESP_OK) {
    ESP_LOGE(TAG, "No safety timer, the motor stays off");
    this->cut_timer_ = nullptr;
  }
#endif

  this->feeder_ = std::make_unique<Feeder>(*this, this->config_);
  this->feeder_->begin();

  this->dispense_sensor_->add_on_state_callback([this](bool on) {
    if (on)
      this->feeder_->on_pulse();
  });
  if (this->food_low_sensor_ != nullptr) {
    this->food_low_sensor_->add_on_state_callback([this](bool low) { this->feeder_->set_food_low(low); });
    // The sensor is set up earlier and may have reported already.
    if (this->food_low_sensor_->has_state())
      this->feeder_->set_food_low(this->food_low_sensor_->state);
  }

#ifdef USE_MQTT
  auto *client = mqtt::global_mqtt_client;
  client->set_birth_message({this->topic_("availability"), "online", 1, true});
  client->set_last_will({this->topic_("availability"), "offline", 1, true});
  client->set_shutdown_message({this->topic_("availability"), "offline", 1, true});
  client->subscribe(
      this->topic_("command"),
      [this](StringRef, StringRef payload) {
        this->feeder_->on_command(std::string(payload.c_str(), payload.size()));
      },
      1);
  client->subscribe(
      this->topic_("event/ack"),
      [this](StringRef, StringRef payload) {
        this->feeder_->on_event_ack(std::string(payload.c_str(), payload.size()));
      },
      1);
  client->set_on_connect([this](bool) { this->feeder_->on_connected(); });
  client->set_on_disconnect([this](mqtt::MQTTClientDisconnectReason) { this->feeder_->on_disconnected(); });
#endif
}

void AipapComponent::loop() {
#ifdef USE_ESP32
  // The loop is alive: push the cut-off back. This fails harmlessly once the timer has fired.
  if (this->motor_on_ && !this->cut_off_)
    esp_timer_restart(this->cut_timer_, CUT_OFF_US);
#endif
  const uint32_t now = millis();
  if (now - this->last_tick_ < TICK_MS)
    return;
  this->last_tick_ = now;
#ifndef USE_MQTT
  // No broker: print what would be sent. Events wait for receive_event_ack().
  if (!this->announced_) {
    this->announced_ = true;
    this->feeder_->on_connected();
  }
#endif
  this->feeder_->tick();
}

void AipapComponent::dump_config() {
  ESP_LOGCONFIG(TAG,
                "AIPAP feeder:\n"
                "  Device id: %s\n"
                "  Grams per pulse: %u\n"
                "  Ceiling: %u g per portion, %u g per 24 h\n"
                "  Clock set: %s",
                this->config_.device_id.c_str(), this->step_g(), this->config_.ceiling_portion_g,
                this->config_.ceiling_daily_g, YESNO(this->wall_s() != 0));
}

uint64_t AipapComponent::mono_ms() { return millis_64(); }

int64_t AipapComponent::wall_s() {
  const ESPTime now = this->time_->utcnow();
  return now.is_valid() ? static_cast<int64_t>(now.timestamp) : 0;
}

void AipapComponent::publish(const char *suffix, const std::string &payload, bool retain) {
#ifdef USE_MQTT
  ESP_LOGD(TAG, "publish %s", suffix);
  mqtt::global_mqtt_client->publish(this->topic_(suffix), payload, 1, retain);
#else
  ESP_LOGI(TAG, "publish %s %s", suffix, payload.c_str());
#endif
}

#ifdef AIPAP_QEMU_RAM_STORAGE
// QEMU flushes its whole flash cache after every flash write, so saving the state takes
// about 40 s there. This test build keeps the state and the queue in memory only.
bool AipapComponent::load_state(State &state) { return false; }
bool AipapComponent::save_state(const State &state) { return true; }
bool AipapComponent::load_event(size_t slot, EventRecord &event) {
  const auto found = this->ram_events_.find(slot);
  if (found == this->ram_events_.end())
    return false;
  event = found->second;
  return true;
}
bool AipapComponent::save_event(size_t slot, const EventRecord &event) {
  this->ram_events_[slot] = event;
  return true;
}
#else
bool AipapComponent::load_state(State &state) {
#ifdef USE_HOST
  auto *bytes = reinterpret_cast<uint8_t *>(&state);
  for (size_t i = 0; i < STATE_PIECES; i++) {
    Piece piece;
    if (!this->state_pref_[i].load(&piece))
      return false;
    std::memcpy(bytes + i * PIECE, piece.data, std::min(PIECE, sizeof(State) - i * PIECE));
  }
  return true;
#else
  // One preference: flash storage replaces it as a whole, never in part.
  return this->state_pref_.load(&state);
#endif
}

bool AipapComponent::save_state(const State &state) {
  bool saved = true;
#ifdef USE_HOST
  const auto *bytes = reinterpret_cast<const uint8_t *>(&state);
  for (size_t i = 0; i < STATE_PIECES; i++) {
    Piece piece{};
    std::memcpy(piece.data, bytes + i * PIECE, std::min(PIECE, sizeof(State) - i * PIECE));
    saved = this->state_pref_[i].save(&piece) && saved;
  }
#else
  saved = this->state_pref_.save(&state);
#endif
  // Write now, not at the next flash interval: a command id must survive a power cut.
  return global_preferences->sync() && saved;
}

bool AipapComponent::load_event(size_t slot, EventRecord &event) { return this->event_pref_[slot].load(&event); }

bool AipapComponent::save_event(size_t slot, const EventRecord &event) {
  const bool saved = this->event_pref_[slot].save(&event);
  return global_preferences->sync() && saved;
}
#endif

// Off in the reverse order of on, so the direction line never moves a powered driver.
void AipapComponent::drive_motor_(bool on) {
  if (on) {
    if (this->direction_ != nullptr)
      this->direction_->turn_on();
    this->motor_->turn_on();
  } else {
    this->motor_->turn_off();
    if (this->direction_ != nullptr)
      this->direction_->turn_off();
  }
}

void AipapComponent::motor(bool on) {
  if (!on) {
    this->drive_motor_(false);
    this->motor_on_ = false;
#ifdef USE_ESP32
    if (this->cut_timer_ != nullptr)
      esp_timer_stop(this->cut_timer_);
#endif
    return;
  }
  this->cut_off_ = false;
#ifdef USE_ESP32
  // Armed before the motor starts. No timer, no motor: the dispense ends as interrupted.
  if (this->cut_timer_ == nullptr || esp_timer_start_once(this->cut_timer_, CUT_OFF_US) != ESP_OK) {
    this->cut_off_ = true;
    return;
  }
#endif
  this->motor_on_ = true;
  this->drive_motor_(true);
}

#ifdef USE_ESP32
void AipapComponent::cut_motor_(void *component) {
  auto *self = static_cast<AipapComponent *>(component);
  // Off first, then the flag: a new dispense can never be left running with the flag cleared.
  self->drive_motor_(false);
  self->cut_off_ = true;
}
#endif

}  // namespace esphome::aipap

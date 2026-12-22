#pragma once

// ESPHome side of the feeder: flash, clock, MQTT, motor, and sensors. The rules are in core.cpp.

#include <atomic>
#include <map>
#include <memory>
#include <string>

#include "core.h"
#include "esphome/components/binary_sensor/binary_sensor.h"
#include "esphome/components/output/binary_output.h"
#include "esphome/components/time/real_time_clock.h"
#include "esphome/core/component.h"
#include "esphome/core/preferences.h"
#ifdef USE_ESP32
#include <esp_timer.h>
#endif
#if defined(AIPAP_QEMU_RAM_STORAGE) && !defined(USE_ETHERNET_OPENETH)
#error "AIPAP_QEMU_RAM_STORAGE loses all data at power-off: it is only for the QEMU test"
#endif

namespace esphome::aipap {

class AipapComponent : public Component, public Port {
 public:
  void setup() override;
  void loop() override;
  void dump_config() override;
  void on_shutdown() override { this->motor(false); }
  // After the outputs and sensors, before MQTT connects.
  float get_setup_priority() const override { return setup_priority::DATA; }

  void set_device_id(const std::string &id) { this->config_.device_id = id; }
  void set_model(const std::string &manufacturer, const std::string &model) {
    this->config_.manufacturer = manufacturer;
    this->config_.model = model;
  }
  void set_firmware(const std::string &name, const std::string &version) {
    this->config_.firmware_name = name;
    this->config_.firmware_version = version;
  }
  void set_step_default(uint16_t step_g) { this->config_.step_g = step_g; }
  void set_ceiling(uint16_t portion_g, uint16_t daily_g) {
    this->config_.ceiling_portion_g = portion_g;
    this->config_.ceiling_daily_g = daily_g;
  }
  void set_schedule_max_entries(uint8_t count) { this->config_.schedule_max_entries = count; }
  void set_button_portion_g(uint16_t grams) { this->config_.button_portion_g = grams; }
  void set_pulse_timeout(uint32_t ms) { this->config_.pulse_timeout_ms = ms; }
  void set_time(time::RealTimeClock *time) { this->time_ = time; }
  void set_motor_output(output::BinaryOutput *motor) { this->motor_ = motor; }
  // Optional second line of a motor driver, switched together with motor_output.
  void set_motor_direction_output(output::BinaryOutput *direction) { this->direction_ = direction; }
  void set_dispense_sensor(binary_sensor::BinarySensor *sensor) { this->dispense_sensor_ = sensor; }
  void set_food_low_sensor(binary_sensor::BinarySensor *sensor) { this->food_low_sensor_ = sensor; }

  // For YAML lambdas: actions of a person at the device.
  bool button_feed() { return this->feeder_->button_feed(); }
  void clear_fault() { this->feeder_->clear_fault(); }
  bool set_step_g(uint16_t grams) { return this->feeder_->set_step_g(grams); }
  // The motor is running for a portion.
  bool dispensing() const { return this->feeder_ != nullptr && this->feeder_->dispensing(); }
  bool jammed() const { return this->feeder_ != nullptr && this->feeder_->state().jammed; }
  uint16_t step_g() const { return this->feeder_ != nullptr ? this->feeder_->step_g() : this->config_.step_g; }
  // For a build without MQTT (host): deliver a message as if it came from the gateway.
  void receive_command(const std::string &payload) { this->feeder_->on_command(payload); }
  void receive_event_ack(const std::string &payload) { this->feeder_->on_event_ack(payload); }

  uint64_t mono_ms() override;
  int64_t wall_s() override;
  void publish(const char *suffix, const std::string &payload, bool retain) override;
  bool load_state(State &state) override;
  bool save_state(const State &state) override;
  bool load_event(size_t slot, EventRecord &event) override;
  bool save_event(size_t slot, const EventRecord &event) override;
  void motor(bool on) override;
  bool motor_cut_off() override { return this->cut_off_; }

 protected:
  void drive_motor_(bool on);
#ifdef USE_ESP32
  // Runs in the esp_timer task when the main loop stopped pushing the timer back.
  static void cut_motor_(void *component);
  esp_timer_handle_t cut_timer_{nullptr};
#endif
  std::atomic<bool> cut_off_{false};
  bool motor_on_{false};
  std::string topic_(const char *suffix) const { return "aipap/v0/" + this->config_.device_id + "/" + suffix; }

  Config config_;
  std::unique_ptr<Feeder> feeder_;
  time::RealTimeClock *time_{nullptr};
  output::BinaryOutput *motor_{nullptr};
  output::BinaryOutput *direction_{nullptr};
  binary_sensor::BinarySensor *dispense_sensor_{nullptr};
  binary_sensor::BinarySensor *food_low_sensor_{nullptr};
  uint32_t last_tick_{0};
#ifndef USE_MQTT
  bool announced_{false};
#endif

#ifdef USE_HOST
  // A host preference holds at most 255 bytes, so the state is stored in pieces.
  static constexpr size_t PIECE = 200;
  struct Piece {
    uint8_t data[PIECE];
  };
  static constexpr size_t STATE_PIECES = (sizeof(State) + PIECE - 1) / PIECE;
  ESPPreferenceObject state_pref_[STATE_PIECES];
#else
  ESPPreferenceObject state_pref_;
#endif
  ESPPreferenceObject event_pref_[EVENT_SLOTS];
#ifdef AIPAP_QEMU_RAM_STORAGE
  std::map<size_t, EventRecord> ram_events_;
#endif
};

}  // namespace esphome::aipap

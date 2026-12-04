#include "dslvm.hpp"
#include "stdlib/invocation.hpp"

#include <charconv>
#include <cstring>
#include <sys/resource.h>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <optional>

using dslvm::Args;
using dslvm::Error;
using dslvm::Value;

namespace {
class Transport {
  struct CloseFile {
    void operator()(FILE* file) const { std::fclose(file); }
  };
  std::unique_ptr<FILE, CloseFile> output_;
  std::unique_ptr<FILE, CloseFile> input_;

  std::string line() {
    char* buffer = nullptr;
    size_t capacity = 0;
    const auto size = getline(&buffer, &capacity, input_.get());
    std::unique_ptr<char, decltype(&std::free)> owned(buffer, std::free);
    if (size <= 0 || buffer[size - 1] != '\n') throw Error("BRIDGE_IO", "browser transport closed");
    return std::string(buffer, static_cast<size_t>(size - 1));
  }

  std::string decode(const std::string& hex) {
    auto digit = [](char c) {
      if (c >= '0' && c <= '9') return c - '0';
      if (c >= 'a' && c <= 'f') return c - 'a' + 10;
      throw Error("BRIDGE_IO", "invalid browser transport encoding");
    };
    if (hex.size() % 2 != 0) throw Error("BRIDGE_IO", "invalid browser transport length");
    std::string value;
    value.reserve(hex.size() / 2);
    for (size_t i = 0; i < hex.size(); i += 2) {
      value.push_back(static_cast<char>(digit(hex[i]) * 16 + digit(hex[i + 1])));
    }
    return value;
  }

 public:
  std::vector<std::string> request(const std::string& method, const Args& args) {
    if (!output_) output_.reset(fdopen(3, "w"));
    if (!input_) input_.reset(fdopen(4, "r"));
    if (!output_ || !input_) throw Error("BRIDGE_IO", "browser transport unavailable");
    std::string request = "[" + dslvm::json_escape(method);
    for (const auto& arg : args) request += "," + dslvm::json_escape(arg.s);
    request += "]\n";
    if (std::fwrite(request.data(), 1, request.size(), output_.get()) != request.size() ||
        std::fflush(output_.get()) != 0) {
      throw Error("BRIDGE_IO", "could not send browser command");
    }
    const auto status = line();
    if (status == "pause") throw Error("APP_FAIL", decode(line()));
    if (status == "error") throw Error("BROWSER_ERROR", decode(line()));
    if (status != "ok") throw Error("BRIDGE_IO", "invalid browser transport reply");
    const auto count_text = line();
    if (count_text.empty() || count_text.find_first_not_of("0123456789") != std::string::npos ||
        count_text.size() > 9) throw Error("BRIDGE_IO", "invalid browser reply count");
    const auto count = std::stoul(count_text);
    std::vector<std::string> values;
    for (size_t i = 0; i < count; ++i) values.push_back(decode(line()));
    return values;
  }
};

void bind(dslvm::Registry& registry, Transport& transport) {
  registry.context("browser", "Browser");
  auto method = [&](std::string name, std::vector<std::string> params, std::string result) {
    registry.method("Browser", name, std::move(params), result,
      [&, name, result](void*, Args& args) {
        auto values = transport.request(name, args);
        if (result == "StrList") {
          return Value::object("StrList", registry.std_collections().make_str_list(std::move(values)));
        }
        if (result == "void") return Value::none();
        if (values.size() != 1) throw Error("BRIDGE_IO", "expected one browser reply value");
        return Value::string(std::move(values[0]));
      },
      dslvm::dry([&, result](void*, Args&) {
        if (result == "StrList") {
          return Value::object("StrList", registry.dry_collections().make_str_list());
        }
        if (result == "string") return Value::string("");
        return Value::none();
      }));
  };
  method("tabs", {}, "StrList");
  method("html", {}, "string");
  method("links", {}, "StrList");
  method("links", {"string"}, "StrList");
  method("fetch", {"string"}, "string");
  method("save", {"string"}, "void");
  method("render", {"string"}, "string");
  method("render", {"string", "string"}, "string");
  method("download", {"string", "string"}, "void");
  method("postback", {"string", "string"}, "void");
  method("pause_for_human", {"string"}, "void");
}
}

int main(int argc, char** argv) {
  if (argc < 4 || std::string(argv[2]) != "--restricted-v1") return 2;
  for (const auto& [name, resource] : {std::pair{"LMBROWSER_VM_CPU_SECONDS", RLIMIT_CPU},
                                       std::pair{"LMBROWSER_VM_MEMORY_BYTES", RLIMIT_AS}}) {
    if (const auto* raw = std::getenv(name)) {
      rlim_t value{};
      const auto* end = raw + std::strlen(raw);
      const auto parsed = std::from_chars(raw, end, value);
      if (parsed.ec != std::errc{} || parsed.ptr != end) return 2;
      if (value) {
        const struct rlimit limit{value, value};
        if (setrlimit(resource, &limit) != 0) return 2;
      }
    }
  }
  dslvm::Registry registry;
  // Keep the compiler ABI, but deny ambient I/O in both real and dry slots.
  auto deny = [](Args&) -> Value { throw Error("CAPABILITY_DENIED", "Operation unavailable in browser programs"); };
  auto block = [&](const char* name, std::vector<std::string> params, const char* result) {
    registry.override_std_function(name, std::move(params), result, deny, dslvm::dry(deny));
  };
  block("file_read", {"string"}, "string");
  block("file_lines", {"string"}, "StrList");
  block("file_exists", {"string"}, "bool");
  block("file_write", {"string", "string"}, "void");
  block("file_append", {"string", "string"}, "void");
  block("rest_cli", {"StrList"}, "string");
  block("rest_config", {"string", "string"}, "void");
  block("rest_route", {"string", "string", "string"}, "void");
  block("rest_serve", {}, "void");
  block("rest_stop", {}, "void");
  registry.set_rest_hooks(nullptr, {}, {});
  registry.set_std_output(&std::cerr);
  Transport transport;
  bind(registry, transport);
  if (argc == 4 && std::string(argv[3]) == "--lmcode-signatures") {
    for (const auto& signature : registry.signatures()) std::cout << signature << '\n';
    return 0;
  }
  int at = 3;
  const bool dry_flag = std::string(argv[at]) == "--dry-run";
  if (dry_flag) ++at;
  if (at >= argc - 1 || std::string(argv[at]) != "--lmcode") {
    return dslvm::failure_frame("cli", Error("CLI_USAGE", "expected [--dry-run] --lmcode FILE [FILE ...]"));
  }
  std::vector<std::string> files;
  while (++at < argc) {
    std::string file = argv[at];
    if (file.empty() || file.rfind("--", 0) == 0) {
      return dslvm::failure_frame("cli", Error("CLI_USAGE", "invalid program file argument"));
    }
    files.push_back(std::move(file));
  }
  std::optional<dslvm::InvocationResults> invocation;
  try {
    invocation.emplace(dry_flag && !std::getenv("LMCODE_INVOCATION_FILE")
      ? dslvm::InvocationResults::from_command(files, true)
      : dslvm::InvocationResults::from_command(files));
  } catch (const Error& error) {
    return dslvm::failure_frame("cli", error);
  }
  auto& results = *invocation;
  if (dry_flag && !results.dry()) {
    return dslvm::failure_frame("cli", Error("CLI_USAGE", "dry flag contradicts invocation metadata"));
  }
  std::string schema;
  dslvm::ResultContract contract;
  try {
    schema = dslvm::read_file(argv[1]);
    contract = dslvm::ResultContract::from_schema(schema);
  } catch (const Error& error) {
    results.fail(std::nullopt, "load", error);
    return results.write_frame(std::cout);
  }
  std::vector<std::pair<size_t, dslvm::Program>> programs;
  for (const auto& part : results.registrations()) {
    try {
      programs.emplace_back(part.index, dslvm::Program::load(dslvm::read_file(part.file), schema, registry));
    } catch (const Error& error) {
      results.fail(part.index, "load", error);
      return results.write_frame(std::cout);
    }
  }
  dslvm::Context context;
  context.set_dry(results.dry());
  context.set("browser", &transport);
  for (auto& [index, program] : programs) {
    try {
      auto& sink = results.select(index, registry, contract);
      program.run(context, registry);
      const auto json = sink.json();
      auto data = dslvm::stdlib::json_detail::Parser(json).val();
      sink.reset();
      sink.put("data_trust", Value::string("untrusted_program_and_page_data"));
      sink.put("data", Value::object("Json", &data));
      results.complete(index);
    } catch (const Error& error) {
      results.fail(index, error.code == "APP_FAIL" ? "app" : "run", error);
      break;
    }
  }
  return results.write_frame(std::cout);
}

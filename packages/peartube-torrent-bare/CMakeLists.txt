cmake_minimum_required(VERSION 3.25)

find_package(cmake-bare REQUIRED PATHS node_modules/cmake-bare)

project(peartube_torrent_bare C)

option(BARE_ADDON "Build the PearTube Torrent Bare native addon" ON)

bare_target(target)
message(STATUS "Found cmake-bare (target=${target})")

if(NOT BARE_ADDON)
  return()
endif()

# Ensure ${CMAKE_BINARY_DIR}/_bare/package.json exists before cmake-bare calls
# install_node_module(bare-headers), otherwise npm walks up to the repo root
# package.json and --force prunes devDependencies from root node_modules/.
if(NOT EXISTS "${CMAKE_BINARY_DIR}/_bare/package.json")
  file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/_bare")
  file(WRITE "${CMAKE_BINARY_DIR}/_bare/package.json" "{}\n")
endif()

if(NOT DEFINED RUST_TARGET)
  if(target STREQUAL "darwin-arm64")
    set(RUST_TARGET "aarch64-apple-darwin")
  elseif(target STREQUAL "darwin-x64")
    set(RUST_TARGET "x86_64-apple-darwin")
  elseif(target STREQUAL "ios-arm64")
    set(RUST_TARGET "aarch64-apple-ios")
  elseif(target STREQUAL "ios-arm64-simulator")
    set(RUST_TARGET "aarch64-apple-ios-sim")
  elseif(target STREQUAL "linux-arm64")
    set(RUST_TARGET "aarch64-unknown-linux-gnu")
  elseif(target STREQUAL "linux-x64")
    set(RUST_TARGET "x86_64-unknown-linux-gnu")
  elseif(target STREQUAL "android-arm64")
    set(RUST_TARGET "aarch64-linux-android")
  elseif(target STREQUAL "android-arm")
    set(RUST_TARGET "armv7-linux-androideabi")
  elseif(target STREQUAL "android-x64")
    set(RUST_TARGET "x86_64-linux-android")
  else()
    message(FATAL_ERROR "Unsupported Bare target '${target}'; pass -DRUST_TARGET=<triple>")
  endif()
endif()

if(DEFINED ENV{PEARTUBE_TORRENT_DIR} AND NOT "$ENV{PEARTUBE_TORRENT_DIR}" STREQUAL "")
  set(_DEFAULT_TORRENT_DIR "$ENV{PEARTUBE_TORRENT_DIR}")
else()
  set(_DEFAULT_TORRENT_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../../peartube-native-stack/peartube-torrent")
endif()

set(PEARTUBE_TORRENT_DIR "${_DEFAULT_TORRENT_DIR}" CACHE PATH "Path to peartube-torrent crate")
set(RUST_TARGET_DIR "${CMAKE_BINARY_DIR}/cargo" CACHE PATH "Cargo target directory")
set(RUST_INCLUDE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/include" CACHE PATH "Directory containing peartube_torrent.h")
set(RUST_STATIC_LIB "${RUST_TARGET_DIR}/${RUST_TARGET}/release/libpeartube_torrent.a" CACHE FILEPATH "Rust staticlib")
option(SKIP_CARGO_BUILD "Use prebuilt RUST_STATIC_LIB instead of invoking cargo" OFF)

if(SKIP_CARGO_BUILD)
  if(NOT EXISTS "${RUST_STATIC_LIB}")
    message(FATAL_ERROR "SKIP_CARGO_BUILD=ON but RUST_STATIC_LIB not found: ${RUST_STATIC_LIB}")
  endif()
  add_custom_target(peartube_torrent_rust)
else()
  if(NOT EXISTS "${PEARTUBE_TORRENT_DIR}/Cargo.toml")
    message(FATAL_ERROR "peartube-torrent Cargo.toml not found at ${PEARTUBE_TORRENT_DIR}")
  endif()
  find_program(CARGO_EXECUTABLE cargo HINTS "$ENV{HOME}/.cargo/bin" REQUIRED)

  add_custom_command(
    OUTPUT "${RUST_STATIC_LIB}"
    COMMAND "${CMAKE_COMMAND}" -E env "CARGO_TARGET_DIR=${RUST_TARGET_DIR}"
            "${CARGO_EXECUTABLE}" rustc
            --manifest-path "${PEARTUBE_TORRENT_DIR}/Cargo.toml"
            --lib --crate-type staticlib --features c-abi --release
            --target "${RUST_TARGET}"
    DEPENDS
      "${PEARTUBE_TORRENT_DIR}/Cargo.toml"
      "${PEARTUBE_TORRENT_DIR}/src/ffi.rs"
      "${PEARTUBE_TORRENT_DIR}/src/engine.rs"
      "${PEARTUBE_TORRENT_DIR}/src/stream.rs"
      "${PEARTUBE_TORRENT_DIR}/src/config.rs"
      "${PEARTUBE_TORRENT_DIR}/src/select.rs"
      "${PEARTUBE_TORRENT_DIR}/src/cache.rs"
    WORKING_DIRECTORY "${PEARTUBE_TORRENT_DIR}"
    COMMENT "Building peartube-torrent staticlib (${RUST_TARGET})"
    VERBATIM
  )

  add_custom_target(peartube_torrent_rust DEPENDS "${RUST_STATIC_LIB}")
endif()

add_bare_module(torrent)

target_sources(
  ${torrent}
  PRIVATE
    src/addon.c
)

target_include_directories(
  ${torrent}
  PRIVATE
    "${RUST_INCLUDE_DIR}"
)

add_dependencies(${torrent} peartube_torrent_rust)
add_dependencies(${torrent}_module peartube_torrent_rust)

target_link_libraries(
  ${torrent}_module
  PRIVATE
    "${RUST_STATIC_LIB}"
)

if(target MATCHES "^darwin" OR target MATCHES "^ios")
  target_link_libraries(${torrent}_module PRIVATE "-framework Security" "-framework CoreFoundation" iconv)
elseif(target MATCHES "^linux")
  target_link_libraries(${torrent}_module PRIVATE pthread dl m)
  target_link_options(${torrent}_module PRIVATE -Wl,--strip-debug)
elseif(target MATCHES "^android")
  target_link_libraries(${torrent}_module PRIVATE dl m log)
  target_link_options(
    ${torrent}_module
    PRIVATE
      -Wl,--unresolved-symbols=ignore-all
      -Wl,--undefined-version
      -Wl,--strip-debug
      -Wl,-z,max-page-size=16384
  )
endif()

set(PREBUILD_DIR "${CMAKE_CURRENT_SOURCE_DIR}/prebuilds/${target}")
add_custom_command(
  TARGET ${torrent}_module
  POST_BUILD
  COMMAND "${CMAKE_COMMAND}" -E make_directory "${PREBUILD_DIR}"
  COMMAND "${CMAKE_COMMAND}" -E copy_if_different
          "$<TARGET_FILE:${torrent}_module>"
          "${PREBUILD_DIR}/peartube-torrent-bare.bare"
  COMMENT "Staging ${PREBUILD_DIR}/peartube-torrent-bare.bare"
  VERBATIM
)

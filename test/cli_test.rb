# frozen_string_literal: true

# Run: ruby test/cli_test.rb (needs the minitest gem, which is not in the Gemfile)
require 'minitest/autorun'
require 'tmpdir'

module HyperstackVM
  # Normally defined by hyperstack.rb, which cannot be loaded without running the CLI.
  class Error < StandardError; end

  # Replaces the dashboard in watcher.rb, which polls over SSH until interrupted.
  VllmWatcher = Struct.new(:config_loaders, keyword_init: true) do
    def run = config_loaders.each { |loader| loader.config.watch }
  end
end

require_relative '../lib/hyperstack/cli'

# Parses and dispatches for real, but records the VM each command reaches instead of
# contacting Hyperstack. The state file of a VM is <state_dir>/<vm>.json.
class RecordingCLI < HyperstackVM::CLI
  Loader = Struct.new(:path, :config)

  # Doubles as the loader's config, which the CLI passes straight to build_manager.
  Manager = Struct.new(:vm, :state_file, :calls) do
    %i[create delete status watch test list_models switch_model].each do |name|
      define_method(name) { |**opts| calls << [vm, name, opts] }
    end

    def show_local_wireguard(_expected_ips) = nil
  end

  attr_reader :calls

  def initialize(argv, state_dir = nil)
    super(argv)
    @state_dir = state_dir
    @calls = []
  end

  private

  def load_loader(path)
    vm = path[/vm(\d)\.toml\z/, 1]
    Loader.new(path, Manager.new(vm, "#{@state_dir}/#{vm}.json", calls))
  end

  def build_manager(config, **) = config
  def run_create_both(**opts) = pair_config_loaders.each { |loader| loader.config.create(**opts) }
  def run_delete_both(**opts) = pair_config_loaders.each { |loader| loader.config.delete(**opts) }
end

class CLITest < Minitest::Test
  TARGETS = { '1' => %w[1], '2' => %w[2], 'both' => %w[1 2] }.freeze

  # --vm must mean the same before, between and after the words of every command.
  ['create --dry-run', 'delete --dry-run', 'status', 'test', 'model list',
   'model switch qwen38-27b --dry-run'].each do |command|
    define_method("test_vm_option_in_any_position_of_#{command.gsub(/\W+/, '_')}") do
      words = command.split
      TARGETS.each do |vm, targets|
        leading = run_cli("--vm #{vm} #{command}")
        assert_equal targets, leading.map(&:first)
        (1..words.size).each do |position|
          line = words.dup.insert(position, '--vm', vm).join(' ')
          assert_equal leading, run_cli(line), line
        end
      end
    end
  end

  ['test', 'status', 'watch', 'model list'].each do |command|
    # An explicit --vm names the machine to act on, so local state must not redirect it.
    define_method("test_explicit_vm_option_ignores_local_state_for_#{command.tr(' ', '_')}") do
      [%w[2], %w[1], %w[1 2], []].product(TARGETS.to_a) do |active, (vm, targets)|
        ["--vm #{vm} #{command}", "#{command} --vm #{vm}"].each do |line|
          assert_equal targets, run_cli(line, active: active).map(&:first), "#{line} with active VMs #{active}"
        end
      end
    end

    # Only without --vm may a command move on from an absent VM1 to the VM that is up.
    define_method("test_omitted_vm_option_finds_the_active_vm_for_#{command.tr(' ', '_')}") do
      %w[1 2].each { |vm| assert_equal [vm], run_cli(command, active: [vm]).map(&:first) }
    end
  end

  # delete's --vm-id must neither be taken for --vm nor swallow it as an abbreviation.
  def test_vm_option_and_delete_vm_id_stay_separate
    assert_equal [['1', :delete, { vm_id: 5, dry_run: false }]], run_cli('delete --vm-id 5')
    assert_equal [['2', :delete, { vm_id: 5, dry_run: false }]], run_cli('delete --vm-id 5 --vm=2')
  end

  def test_invalid_vm_selector_fails_before_dispatch
    { HyperstackVM::Error => ['--vm 3 test', 'test --vm 3', 'delete --vm=3', 'create --vm --dry-run'],
      OptionParser::MissingArgument => ['test --vm'] }.each do |error, lines|
      lines.each do |line|
        cli = RecordingCLI.new(line.split)
        assert_raises(error, line) { cli.run }
        assert_empty cli.calls, line
      end
    end
  end

  private

  # Runs a command line with a state file in place for each of the active VMs.
  def run_cli(line, active: %w[1])
    Dir.mktmpdir do |dir|
      active.each { |vm| File.write("#{dir}/#{vm}.json", '{"vm_id": 7, "public_ip": "192.0.2.7"}') }
      cli = RecordingCLI.new(line.split, dir)
      capture_io { cli.run }
      cli.calls
    end
  end
end

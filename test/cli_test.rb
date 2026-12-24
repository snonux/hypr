# frozen_string_literal: true

# Run: ruby test/cli_test.rb (needs the minitest gem, which is not in the Gemfile)
require 'minitest/autorun'

module HyperstackVM
  # Normally defined by hyperstack.rb, which cannot be loaded without running the CLI.
  class Error < StandardError; end
end

require_relative '../lib/hyperstack/cli'

# Parses and dispatches for real, but records the VM each command reaches instead of
# reading state files or contacting Hyperstack.
class RecordingCLI < HyperstackVM::CLI
  Loader = Struct.new(:path) { def config = path[/vm(\d)\.toml\z/, 1] }

  Manager = Struct.new(:vm, :calls) do
    %i[create delete status test list_models switch_model].each do |name|
      define_method(name) { |**opts| calls << [vm, name, opts] }
    end

    def show_local_wireguard(_expected_ips) = nil
  end

  attr_reader :calls

  def initialize(argv)
    super
    @calls = []
  end

  private

  def load_loader(path) = Loader.new(path)
  def build_manager(vm, **) = Manager.new(vm, calls)
  def vm1_alive? = true
  def run_create_both(**opts) = %w[1 2].each { |vm| build_manager(vm).create(**opts) }
  def run_delete_both(**opts) = %w[1 2].each { |vm| build_manager(vm).delete(**opts) }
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

  def run_cli(line)
    cli = RecordingCLI.new(line.split)
    capture_io { cli.run }
    cli.calls
  end
end
